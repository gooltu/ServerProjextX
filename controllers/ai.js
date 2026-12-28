'use strict'

// Jewel AI endpoints (CLAUDE.md "Jewel AI", docs/jewel-ai-backend-plan.md §6). Mounted at /ai/
// by routes/ai.js. Prompts and answers pass through and are never stored or logged.

let config = require('../utils/config');
let aiCatalog = require('../utils/aiCatalog');
let aiCredits = require('../utils/aiCredits');
let aiGateway = require('../utils/aiGateway');
let { buildPrompt, estimateTokens, ContextError, PURPOSES } = require('../utils/aiContext');
let { errSummary } = require('../utils/logSafe');

let ai = module.exports;

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEARTBEAT_MS = 15000;
// A cancel before this many answer tokens gives the unit back; later, the answer counts.
const CANCEL_REFUND_TOKENS = 200;
const TRIP_MS = 5 * 60 * 1000;
const HISTORY_PAGE_SIZE = 50;
const HISTORY_MAX_PAGE_SIZE = 100;

// Per-process state: answers streaming now, and tiers switched off after the gateway said the
// balance or a key cap ran out (402).
let inflight = 0;
let trippedUntil = { fast: 0, smart: 0 };

function sendError(res, status, code, message, extra) {
	return res.status(status).json({ error: true, code, message, ...(extra || {}) });
}

function handleKnown(res, err, next) {
	if (err instanceof aiCredits.AiError || err instanceof ContextError)
		return sendError(res, err.status, err.code, err.message, err.extra);
	return next(err);
}

function tripped(model) {
	return Date.now() < trippedUntil[model.tier];
}

// GET /ai/models
ai.getModels = function (req, res) {
	return res.json({ error: false, models: aiCatalog.publicList() });
};

// GET /ai/wallet
ai.getWallet = async function (req, res, next) {
	try {
		let b = await aiCredits.balances(req.user.id);
		return res.json({ error: false, ...b });
	} catch (err) {
		return next(err);
	}
};

// GET /ai/wallet/history?before=<id>&limit=<n>
ai.getHistory = async function (req, res, next) {
	let limit = Number.parseInt(req.query.limit, 10);
	if (!Number.isInteger(limit) || limit < 1) limit = HISTORY_PAGE_SIZE;
	limit = Math.min(limit, HISTORY_MAX_PAGE_SIZE);
	let before = Number.parseInt(req.query.before, 10);
	try {
		let out = await aiCredits.history(req.user.id, { before: Number.isInteger(before) && before > 0 ? before : null, limit });
		return res.json({ error: false, ...out });
	} catch (err) {
		return next(err);
	}
};

function parseChoice(model) {
	if (model === undefined || model === null || model === 'auto') return 'auto';
	return typeof model === 'string' ? model : null;
}

// POST /ai/holds { requestId, model, purpose: 'group_ask' } - takes 1 answer now for a group ask.
ai.createHold = async function (req, res, next) {
	let { requestId, purpose } = req.body || {};
	let choice = parseChoice(req.body && req.body.model);
	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return sendError(res, 400, 'bad_input', 'Invalid requestId');
	if (purpose !== 'group_ask') return sendError(res, 400, 'bad_purpose', 'Holds are only for group asks');
	if (!choice) return sendError(res, 400, 'unknown_model', 'Unknown model');
	try {
		let h = await aiCredits.reserve(req.user.id, { model: choice, purpose, clientRequestId: requestId, hold: true });
		return res.json({
			error: false, holdId: h.requestId, model: h.modelKey, units: h.units,
			expiresAt: new Date(h.holdExpiresAt * 1000).toISOString()
		});
	} catch (err) {
		return handleKnown(res, err, next);
	}
};

// DELETE /ai/holds/:id - the asker backed out; the unit goes back.
ai.cancelHold = async function (req, res, next) {
	if (!UUID.test(req.params.id)) return sendError(res, 404, 'hold_not_found', 'Hold not found');
	try {
		await aiCredits.cancelHold(req.user.id, req.params.id);
		return res.json({ error: false, released: true, balance: (await aiCredits.balances(req.user.id)).models });
	} catch (err) {
		return handleKnown(res, err, next);
	}
};

function smallestInputCap() {
	return Math.min(...Object.values(aiCatalog.MODELS).filter(m => m.kind === 'chat').map(m => m.caps.maxInputTokens));
}

/**
 * POST /ai/chat - streams one answer as server-sent events:
 *   meta  { requestId, model, units }
 *   delta { t }                          (answer text, in order)
 *   done  { model, spent, balance }
 *   error { code, refunded }
 * Errors found before streaming starts are ordinary JSON responses.
 */
ai.chat = async function (req, res, next) {
	let body = req.body || {};
	let { requestId, purpose, holdId } = body;
	let choice = parseChoice(body.model);

	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return sendError(res, 400, 'bad_input', 'Invalid requestId');
	if (!PURPOSES.includes(purpose)) return sendError(res, 400, 'bad_purpose', 'Unknown purpose');
	if (holdId !== undefined && (purpose !== 'group_ask' || typeof holdId !== 'string' || !UUID.test(holdId)))
		return sendError(res, 400, 'bad_input', 'Invalid holdId');
	if (!choice) return sendError(res, 400, 'unknown_model', 'Unknown model');
	if (choice !== 'auto' && !aiCatalog.getModel(choice)) return sendError(res, 400, 'unknown_model', 'Unknown model');

	// Check the input before taking a unit, so a bad request never costs anything.
	let capsModel = holdId || choice === 'auto' ? null : aiCatalog.getModel(choice);
	let prompt;
	try {
		prompt = buildPrompt(purpose, body, { maxInputTokens: capsModel ? capsModel.caps.maxInputTokens : smallestInputCap() });
	} catch (err) {
		return handleKnown(res, err, next);
	}

	if (inflight >= config.aiMaxInflight) return sendError(res, 503, 'busy', 'Jewel AI is busy, try again in a moment');

	let reserved;
	try {
		reserved = holdId
			? await aiCredits.claimHold(req.user.id, holdId)
			: await aiCredits.reserve(req.user.id, { model: choice, purpose, clientRequestId: requestId });
	} catch (err) {
		return handleKnown(res, err, next);
	}

	let model = aiCatalog.getModel(reserved.modelKey);
	if (!model || !aiCatalog.isAvailable(model.key) || !aiGateway.isConfigured(model) || tripped(model)) {
		await aiCredits.release(reserved.requestId, 'failed', { errorCode: 'unavailable' });
		return sendError(res, 503, 'resting', 'Jewel AI is resting, try again soon');
	}

	inflight++;
	let started = Date.now();
	let firstTokenAt = null;
	let finished = false;
	let streamedTokens = 0;
	let controller = new AbortController();

	res.status(200).set({
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		'X-Accel-Buffering': 'no',
		Connection: 'keep-alive'
	});
	if (res.flushHeaders) res.flushHeaders();

	let send = (event, data) => {
		if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};
	let heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, HEARTBEAT_MS);

	// The app closed the stream (cancel, app killed, network gone).
	res.on('close', () => {
		if (!finished) controller.abort();
	});

	send('meta', { requestId: reserved.requestId, model: model.key, units: reserved.units });

	let partial = '';
	try {
		let out = await aiGateway.streamChat(model, prompt.messages, {
			userId: req.user.id,
			signal: controller.signal,
			onDelta: (t) => {
				if (firstTokenAt === null) firstTokenAt = Date.now();
				partial += t;
				send('delta', { t });
			}
		});
		finished = true;

		let completionTokens = out.usage && out.usage.completionTokens != null ? out.usage.completionTokens : estimateTokens(out.text);
		let promptTokens = out.usage && out.usage.promptTokens != null ? out.usage.promptTokens : prompt.estimatedTokens;
		let costUsd = out.usage && out.usage.costUsd != null ? out.usage.costUsd : estimateCost(model, promptTokens, completionTokens);

		await aiCredits.settle(reserved.requestId, {
			gateway: config.aiGateway, gatewayModel: out.gatewayModel, provider: out.provider,
			gatewayRequestId: out.gatewayRequestId, promptTokens, completionTokens, costUsd,
			costEstimated: !(out.usage && out.usage.costUsd != null),
			latencyMs: Date.now() - started, firstTokenMs: firstTokenAt ? firstTokenAt - started : null
		});
		send('done', { model: model.key, spent: reserved.units, balance: (await aiCredits.balances(req.user.id)).models });
	} catch (err) {
		finished = true;
		streamedTokens = estimateTokens(partial);
		let info = {
			gateway: config.aiGateway, gatewayModel: model.ids[config.aiGateway],
			promptTokens: prompt.estimatedTokens, completionTokens: streamedTokens,
			costUsd: estimateCost(model, prompt.estimatedTokens, streamedTokens), costEstimated: true,
			latencyMs: Date.now() - started
		};

		if (err.name === 'AbortError') {
			// Nobody is listening any more; just settle the books.
			if (streamedTokens < CANCEL_REFUND_TOKENS) await aiCredits.release(reserved.requestId, 'cancelled', { ...info, errorCode: 'cancelled' });
			else await aiCredits.settle(reserved.requestId, info);
		} else {
			let code = 'model_unavailable';
			if (err instanceof aiGateway.GatewayError) {
				if (err.status === 402) {
					trippedUntil[model.tier] = Date.now() + TRIP_MS;
					code = 'resting';
					console.error(`Jewel AI: gateway refused for lack of balance or a key cap (${err.code}); ${model.tier} tier paused`);
				} else if (err.status === 429) {
					code = 'busy';
				}
			}
			console.error(`Jewel AI: answer failed on ${model.key}: ${errSummary(err)}`);
			await aiCredits.release(reserved.requestId, 'failed', { ...info, errorCode: String(err.code || 'error').slice(0, 48) });
			send('error', { code, refunded: true });
		}
	} finally {
		inflight--;
		clearInterval(heartbeat);
		if (!res.writableEnded) res.end();
	}
};

function estimateCost(model, promptTokens, completionTokens) {
	return (promptTokens * model.expectedUsd.in + completionTokens * model.expectedUsd.out) / 1e6;
}

// For tests.
ai._reset = function () {
	inflight = 0;
	trippedUntil = { fast: 0, smart: 0 };
};
