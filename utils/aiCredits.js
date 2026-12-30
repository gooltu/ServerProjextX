'use strict';

// Jewel AI credit lots and ledger (docs/jewel-ai-backend-plan.md §3). The only module that
// writes ai_credit_lots / ai_credit_ledger / ai_requests.
//
// - A unit is taken when the request is reserved (held for a group ask, running otherwise), so
//   parallel requests can't spend the same last unit: every reserve locks the user's jcusers row.
// - A failed, cancelled or expired request gives its unit back to the same lot.
// - Times are computed and compared in SQL (NOW(), DATE_ADD) and read back as UNIX_TIMESTAMP,
//   so the Node process's time zone never matters.

let crypto = require('crypto');

let knex = require('../db/knex');
let config = require('./config');
let { getModel, isAvailable, MODELS } = require('./aiCatalog');
let { pickLot } = require('./aiRouting');

class AiError extends Error {
	constructor(status, code, message, extra) {
		super(message || code);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

const MAX_INFLIGHT_PER_USER = 1;
const HOLD_SECONDS = 5 * 60;
const MAX_GRANT_UNITS = 1000000;
const MAX_VALID_DAYS = 3650;

function usableLots(db, userId) {
	return db('ai_credit_lots')
		.where({ user_id: userId })
		.where('units_left', '>', 0)
		.whereRaw('expires_at > NOW()')
		.orderBy([{ column: 'expires_at', order: 'asc' }, { column: 'id', order: 'asc' }])
		.select('id', 'model_key', 'unit', 'units_left', knex.raw('UNIX_TIMESTAMP(expires_at) as expires_ts'));
}

/**
 * Adds a lot. Idempotent on (source, sourceRef, modelKey): a repeat returns the existing lot.
 * @param {object|null} trx a transaction to join (e.g. a gift redeem's), or null for its own
 * @returns {Promise<{ lotId: number, created: boolean }>}
 */
async function grant(trx, userId, { modelKey, units, validDays, source, sourceRef }) {
	let model = getModel(modelKey);
	if (!model) throw new AiError(400, 'unknown_model', `Unknown model ${modelKey}`);
	if (!Number.isInteger(units) || units < 1 || units > MAX_GRANT_UNITS)
		throw new AiError(400, 'bad_units', 'units must be a positive integer');
	if (!Number.isInteger(validDays) || validDays < 1 || validDays > MAX_VALID_DAYS)
		throw new AiError(400, 'bad_valid_days', 'validDays must be a positive integer');
	if (typeof source !== 'string' || !source || typeof sourceRef !== 'string' || !sourceRef)
		throw new AiError(400, 'bad_source', 'source and sourceRef are required');

	let run = async (t) => {
		let existing = await t('ai_credit_lots').where({ source, source_ref: sourceRef, model_key: modelKey }).first('id');
		if (existing) return { lotId: existing.id, created: false };

		let [lotId] = await t('ai_credit_lots').insert({
			user_id: userId,
			model_key: modelKey,
			unit: model.unit,
			units_granted: units,
			units_left: units,
			expires_at: t.raw('DATE_ADD(NOW(), INTERVAL ? DAY)', [validDays]),
			source,
			source_ref: sourceRef
		});
		await t('ai_credit_ledger').insert({ user_id: userId, lot_id: lotId, model_key: modelKey, delta: units, reason: 'grant' });
		return { lotId, created: true };
	};

	try {
		return trx ? await run(trx) : await knex.transaction(run);
	} catch (err) {
		if (err.code === 'ER_DUP_ENTRY') {
			let raced = await (trx || knex)('ai_credit_lots').where({ source, source_ref: sourceRef, model_key: modelKey }).first('id');
			if (raced) return { lotId: raced.id, created: false };
		}
		throw err;
	}
}

/**
 * Takes the units for one request and records it.
 * @param {{ model: string, purpose: string, clientRequestId: string, hold?: boolean, units?: number, kind?: string }} opts
 *   hold: true makes a group-ask hold (status held, expires in 5 minutes) instead of a running request
 * @returns {Promise<{ requestId: string, modelKey: string, lotId: number, units: number, holdExpiresAt?: number }>}
 * @throws AiError no_balance (402), in_flight (409), duplicate_request (409), unknown_model (400),
 *   daily_limit (429, the fair-use cap: config.aiDailyLimit answers in any 24 hours)
 */
async function reserve(userId, opts) {
	let { model: choice, purpose, clientRequestId } = opts;
	let units = opts.units || 1;
	let kind = opts.kind || 'chat';

	if (choice !== 'auto') {
		let m = getModel(choice);
		if (!m || m.kind !== kind) throw new AiError(400, 'unknown_model', 'Unknown model');
		if (!isAvailable(choice)) throw new AiError(503, 'model_unavailable', 'This model is not available right now');
	}

	try {
		return await knex.transaction(async trx => {
			// Serialises every reserve for this user.
			let user = await trx('jcusers').where({ id: userId }).forUpdate().first('id');
			if (!user) throw new AiError(404, 'no_user', 'User not found');

			let dup = await trx('ai_requests').where({ user_id: userId, client_request_id: clientRequestId }).first('id', 'status');
			if (dup) throw new AiError(409, 'duplicate_request', 'This request was already made', { requestId: dup.id, status: dup.status });

			let inflight = await trx('ai_requests').where({ user_id: userId })
				.where(q => q.where('status', 'running')
					.orWhere(q2 => q2.where('status', 'held').whereRaw('hold_expires_at > NOW()')))
				.count({ n: '*' }).first();
			if (Number(inflight.n) >= MAX_INFLIGHT_PER_USER)
				throw new AiError(409, 'in_flight', 'Another answer is still being made');

			// Counted in SQL under the user lock, so it holds across instances.
			if (config.aiDailyLimit > 0) {
				let today = await trx('ai_requests').where({ user_id: userId })
					.whereNotIn('status', ['failed', 'cancelled', 'expired'])
					.whereRaw('created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)')
					.count({ n: '*' }).first();
				if (Number(today.n) >= config.aiDailyLimit)
					throw new AiError(429, 'daily_limit', "You've reached today's limit, come back tomorrow");
			}

			let lots = await usableLots(trx, userId).forUpdate();
			let lot = pickLot(lots, choice, { kind, units });
			if (!lot) {
				let extra = { model: choice };
				if (choice === 'auto') {
					extra.smartModels = [...new Set(lots.filter(l => {
						let m = getModel(l.model_key);
						return m && m.kind === kind && m.tier === 'smart' && isAvailable(m.key);
					}).map(l => l.model_key))];
				}
				throw new AiError(402, 'no_balance', 'No balance for this model', extra);
			}

			let requestId = crypto.randomUUID();
			await trx('ai_credit_lots').where({ id: lot.id }).decrement('units_left', units);
			await trx('ai_requests').insert({
				id: requestId,
				user_id: userId,
				client_request_id: clientRequestId,
				purpose,
				model_key: lot.model_key,
				lot_id: lot.id,
				units,
				status: opts.hold ? 'held' : 'running',
				hold_expires_at: opts.hold ? trx.raw('DATE_ADD(NOW(), INTERVAL ? SECOND)', [HOLD_SECONDS]) : null
			});
			await trx('ai_credit_ledger').insert({
				user_id: userId, lot_id: lot.id, model_key: lot.model_key, delta: -units, reason: 'spend', request_id: requestId
			});

			let out = { requestId, modelKey: lot.model_key, lotId: lot.id, units };
			if (opts.hold) {
				let row = await trx('ai_requests').where({ id: requestId }).first(trx.raw('UNIX_TIMESTAMP(hold_expires_at) as ts'));
				out.holdExpiresAt = Number(row.ts);
			}
			return out;
		});
	} catch (err) {
		if (err.code === 'ER_DUP_ENTRY') throw new AiError(409, 'duplicate_request', 'This request was already made');
		throw err;
	}
}

/**
 * Turns this user's live hold into a running request.
 * @returns {Promise<{ requestId, modelKey, units, purpose }>}
 * @throws AiError hold_not_found (404), hold_expired (410)
 */
async function claimHold(userId, holdId) {
	return knex.transaction(async trx => {
		let row = await trx('ai_requests').where({ id: holdId, user_id: userId }).forUpdate()
			.first('id', 'model_key', 'units', 'purpose', 'status', trx.raw('hold_expires_at > NOW() as live'));
		if (!row || row.status !== 'held') throw new AiError(404, 'hold_not_found', 'Hold not found');
		if (!Number(row.live)) throw new AiError(410, 'hold_expired', 'The hold expired');
		await trx('ai_requests').where({ id: holdId }).update({ status: 'running' });
		return { requestId: row.id, modelKey: row.model_key, units: row.units, purpose: row.purpose };
	});
}

/** Marks a running request done and records what it cost. No balance change. */
async function settle(requestId, info = {}) {
	return knex('ai_requests').where({ id: requestId, status: 'running' }).update({
		status: 'done',
		gateway: info.gateway || null,
		gateway_model: info.gatewayModel || null,
		prompt_tokens: info.promptTokens ?? null,
		completion_tokens: info.completionTokens ?? null,
		cost_usd: info.costUsd ?? null,
		cost_estimated: Boolean(info.costEstimated),
		provider: info.provider || null,
		gateway_request_id: info.gatewayRequestId || null,
		latency_ms: info.latencyMs ?? null,
		first_token_ms: info.firstTokenMs ?? null,
		finished_at: knex.fn.now()
	});
}

/**
 * Ends a held or running request without charging: its units go back to the same lot.
 * Idempotent (only held/running requests are refunded).
 * @param {string} status failed | cancelled | expired
 * @param {object} [info] as settle(), plus errorCode
 * @returns {Promise<boolean>} true if a refund was made
 */
async function release(requestId, status, info = {}) {
	return knex.transaction(async trx => {
		let row = await trx('ai_requests').where({ id: requestId }).forUpdate().first('id', 'user_id', 'lot_id', 'model_key', 'units', 'status');
		if (!row || (row.status !== 'held' && row.status !== 'running')) return false;

		// A document's extra answers may have come from other lots (extend), so each lot gets
		// back what this request still holds from it.
		for (let { lotId, units } of await heldByLot(trx, row.id, row)) {
			await trx('ai_credit_lots').where({ id: lotId }).increment('units_left', units);
			await trx('ai_credit_ledger').insert({
				user_id: row.user_id, lot_id: lotId, model_key: row.model_key, delta: units, reason: 'refund', request_id: row.id
			});
		}
		await trx('ai_requests').where({ id: row.id }).update({
			status,
			error_code: info.errorCode || null,
			gateway: info.gateway || null,
			gateway_model: info.gatewayModel || null,
			prompt_tokens: info.promptTokens ?? null,
			completion_tokens: info.completionTokens ?? null,
			cost_usd: info.costUsd ?? null,
			cost_estimated: Boolean(info.costEstimated),
			latency_ms: info.latencyMs ?? null,
			finished_at: trx.fn.now()
		});
		return true;
	});
}

// What a request still holds, per lot: its spend rows minus its refunds. A request with no
// ledger rows (none today, but cheap to be safe) holds row.units from row.lot_id.
async function heldByLot(trx, requestId, row) {
	let rows = await trx('ai_credit_ledger').where({ request_id: requestId }).whereIn('reason', ['spend', 'refund'])
		.groupBy('lot_id').select('lot_id', trx.raw('-SUM(delta) as held'));
	if (!rows.length) return [{ lotId: row.lot_id, units: row.units }];
	return rows.map(r => ({ lotId: r.lot_id, units: Number(r.held) })).filter(r => r.units > 0);
}

/**
 * Takes more answers for a running request (a document's extra answers), from the same
 * model's lots, soonest expiry first, possibly from several lots.
 * @returns {Promise<Array<{ lotId, units }>|null>} what was taken, or null if the balance is short
 *   (nothing is taken then)
 */
async function extend(requestId, units) {
	if (!Number.isInteger(units) || units < 1) throw new AiError(400, 'bad_units', 'units must be a positive integer');
	return knex.transaction(async trx => {
		let row = await trx('ai_requests').where({ id: requestId }).first('id', 'user_id', 'model_key', 'status');
		if (!row || row.status !== 'running') throw new AiError(409, 'not_running', 'The request is not running');
		await trx('jcusers').where({ id: row.user_id }).forUpdate().first('id');

		let lots = (await usableLots(trx, row.user_id).forUpdate())
			.filter(l => l.model_key === row.model_key)
			.sort((a, b) => (Number(a.expires_ts) - Number(b.expires_ts)) || (Number(a.id) - Number(b.id)));
		if (lots.reduce((n, l) => n + l.units_left, 0) < units) return null;

		let taken = [];
		let need = units;
		for (let l of lots) {
			if (!need) break;
			let n = Math.min(need, l.units_left);
			need -= n;
			taken.push({ lotId: l.id, units: n });
			await trx('ai_credit_lots').where({ id: l.id }).decrement('units_left', n);
			await trx('ai_credit_ledger').insert({
				user_id: row.user_id, lot_id: l.id, model_key: row.model_key, delta: -n, reason: 'spend', request_id: requestId
			});
		}
		await trx('ai_requests').where({ id: requestId }).increment('units', units);
		return taken;
	});
}

/** Gives back what extend() took, while the request itself stays charged. */
async function unextend(requestId, taken) {
	if (!taken || !taken.length) return;
	return knex.transaction(async trx => {
		let row = await trx('ai_requests').where({ id: requestId }).forUpdate().first('id', 'user_id', 'model_key');
		if (!row) return;
		let total = 0;
		for (let { lotId, units } of taken) {
			total += units;
			await trx('ai_credit_lots').where({ id: lotId }).increment('units_left', units);
			await trx('ai_credit_ledger').insert({
				user_id: row.user_id, lot_id: lotId, model_key: row.model_key, delta: units, reason: 'refund', request_id: requestId
			});
		}
		await trx('ai_requests').where({ id: requestId }).decrement('units', total);
	});
}

/** Cancels this user's own hold. */
async function cancelHold(userId, holdId) {
	let row = await knex('ai_requests').where({ id: holdId, user_id: userId }).first('status');
	if (!row || row.status !== 'held') throw new AiError(404, 'hold_not_found', 'Hold not found');
	return release(holdId, 'cancelled');
}

/**
 * Refunds holds past their expiry and running requests stuck for over `staleMinutes` (a crashed
 * process). Run from scripts/ai-expire.js; safe to run anywhere, any number of times.
 */
async function releaseStale(staleMinutes = 15) {
	let ids = await knex('ai_requests')
		.where(q => q.where('status', 'held').whereRaw('hold_expires_at <= NOW()'))
		.orWhere(q => q.where('status', 'running').whereRaw('created_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)', [staleMinutes]))
		.pluck('id');
	let n = 0;
	for (let id of ids) {
		let row = await knex('ai_requests').where({ id }).first('status');
		if (await release(id, row && row.status === 'held' ? 'expired' : 'failed', { errorCode: 'stale' })) n++;
	}
	return n;
}

/** Writes `expire` rows for lots past expiry that still had units, and zeroes them. */
async function expireLots() {
	let lots = await knex('ai_credit_lots').where('units_left', '>', 0).whereRaw('expires_at <= NOW()').select('id');
	let n = 0;
	for (let { id } of lots) {
		let done = await knex.transaction(async trx => {
			let lot = await trx('ai_credit_lots').where({ id }).forUpdate().first('id', 'user_id', 'model_key', 'units_left',
				trx.raw('expires_at <= NOW() as expired'));
			if (!lot || lot.units_left <= 0 || !Number(lot.expired)) return false;
			// Units of a still-running request are not in units_left, so they aren't expired here;
			// a later refund puts them back on this (expired) lot and the next run expires them.
			await trx('ai_credit_lots').where({ id }).update({ units_left: 0 });
			await trx('ai_credit_ledger').insert({
				user_id: lot.user_id, lot_id: lot.id, model_key: lot.model_key, delta: -lot.units_left, reason: 'expire'
			});
			return true;
		});
		if (done) n++;
	}
	return n;
}

/** Per-model balances for the wallet (and for responses that refresh it). */
async function balances(userId) {
	let [lots, held] = await Promise.all([
		usableLots(knex, userId),
		knex('ai_requests').where({ user_id: userId, status: 'held' }).whereRaw('hold_expires_at > NOW()')
			.groupBy('model_key').select('model_key', knex.raw('SUM(units) as units'))
	]);
	let heldBy = new Map(held.map(h => [h.model_key, Number(h.units)]));
	let byModel = new Map();
	for (let l of lots) {
		if (!getModel(l.model_key)) continue;
		let entry = byModel.get(l.model_key);
		if (!entry) {
			entry = { key: l.model_key, unit: l.unit, units: 0, heldUnits: heldBy.get(l.model_key) || 0, lots: [] };
			byModel.set(l.model_key, entry);
		}
		entry.units += l.units_left;
		entry.lots.push({ units: l.units_left, expiresAt: new Date(Number(l.expires_ts) * 1000).toISOString() });
	}
	for (let [key, units] of heldBy) {
		if (!byModel.has(key) && getModel(key))
			byModel.set(key, { key, unit: getModel(key).unit, units: 0, heldUnits: units, lots: [] });
	}
	let models = [...byModel.values()];
	// The order Auto would spend Fast chat balances in: soonest-expiring lot first.
	let autoOrder = [];
	for (let l of lots) {
		let m = getModel(l.model_key);
		if (m && m.kind === 'chat' && m.tier === 'fast' && isAvailable(m.key) && !autoOrder.includes(m.key)) autoOrder.push(m.key);
	}
	return { models, autoOrder };
}

/** Ledger rows, newest first. */
async function history(userId, { before, limit }) {
	let q = knex('ai_credit_ledger as l')
		.leftJoin('ai_requests as r', 'r.id', 'l.request_id')
		.where('l.user_id', userId)
		.orderBy('l.id', 'desc')
		.limit(limit + 1)
		.select('l.id', 'l.model_key', 'l.delta', 'l.reason', 'r.purpose', knex.raw('UNIX_TIMESTAMP(l.created_at) as ts'));
	if (before) q = q.where('l.id', '<', before);
	let rows = await q;
	return {
		entries: rows.slice(0, limit).map(r => ({
			id: Number(r.id), modelKey: r.model_key, delta: r.delta, reason: r.reason, purpose: r.purpose || null,
			createdAt: new Date(Number(r.ts) * 1000).toISOString()
		})),
		hasMore: rows.length > limit
	};
}

module.exports = {
	AiError, grant, reserve, claimHold, settle, release, extend, unextend, cancelHold, releaseStale, expireLots, balances, history,
	MAX_INFLIGHT_PER_USER, HOLD_SECONDS, MODELS
};
