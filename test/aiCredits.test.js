'use strict';

// Jewel AI credit lots/ledger (utils/aiCredits.js) against the real test DB.

const { knex } = require('./helpers/db');
const { createTestUser } = require('./helpers/fixtures');
const aiCredits = require('../utils/aiCredits');
const deleteUser = require('../utils/deleteUser');

let seq = 0;
const rid = () => `req-${Date.now()}-${++seq}`;

async function grant(userId, modelKey, units, validDays = 30, sourceRef = `g${++seq}`) {
	return aiCredits.grant(null, userId, { modelKey, units, validDays, source: 'gift', sourceRef });
}

async function lot(id) {
	return knex('ai_credit_lots').where({ id }).first();
}

async function expectAiError(promise, code) {
	await expect(promise).rejects.toMatchObject({ code });
}

describe('grant', () => {
	test('adds a lot and a grant ledger row', async () => {
		const user = await createTestUser();
		const { lotId, created } = await grant(user.id, 'llama', 100);
		expect(created).toBe(true);
		const row = await lot(lotId);
		expect(row).toMatchObject({ user_id: user.id, model_key: 'llama', unit: 'answer', units_granted: 100, units_left: 100, source: 'gift' });
		const ledger = await knex('ai_credit_ledger').where({ user_id: user.id }).select();
		expect(ledger).toEqual([expect.objectContaining({ lot_id: lotId, delta: 100, reason: 'grant' })]);
	});

	test('is idempotent on source + sourceRef + model', async () => {
		const user = await createTestUser();
		const a = await grant(user.id, 'llama', 100, 30, 'redeem-1');
		const b = await grant(user.id, 'llama', 100, 30, 'redeem-1');
		expect(b).toEqual({ lotId: a.lotId, created: false });
		expect(await knex('ai_credit_lots').count({ n: '*' }).first()).toEqual({ n: 1 });
		expect(await knex('ai_credit_ledger').count({ n: '*' }).first()).toEqual({ n: 1 });
	});

	test('rejects unknown models and bad amounts', async () => {
		const user = await createTestUser();
		await expectAiError(grant(user.id, 'nope', 1), 'unknown_model');
		await expectAiError(grant(user.id, 'llama', 0), 'bad_units');
		await expectAiError(grant(user.id, 'llama', 1.5), 'bad_units');
		await expectAiError(grant(user.id, 'llama', 1, 0), 'bad_valid_days');
	});

	test('joins a caller transaction (rolled back with it)', async () => {
		const user = await createTestUser();
		await expect(knex.transaction(async trx => {
			await aiCredits.grant(trx, user.id, { modelKey: 'llama', units: 5, validDays: 1, source: 'gift', sourceRef: 'tx' });
			throw new Error('redeem failed');
		})).rejects.toThrow('redeem failed');
		expect(await knex('ai_credit_lots').count({ n: '*' }).first()).toEqual({ n: 0 });
	});
});

describe('reserve / settle / release', () => {
	test('Auto spends the lot that expires soonest', async () => {
		const user = await createTestUser();
		const later = await grant(user.id, 'llama', 10, 30);
		const sooner = await grant(user.id, 'deepseek', 10, 5);
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		expect(r).toMatchObject({ modelKey: 'deepseek', lotId: sooner.lotId, units: 1 });
		expect((await lot(sooner.lotId)).units_left).toBe(9);
		expect((await lot(later.lotId)).units_left).toBe(10);
		const req = await knex('ai_requests').where({ id: r.requestId }).first();
		expect(req).toMatchObject({ status: 'running', model_key: 'deepseek', purpose: 'thread', units: 1 });
		const spend = await knex('ai_credit_ledger').where({ reason: 'spend' }).first();
		expect(spend).toMatchObject({ delta: -1, request_id: r.requestId, lot_id: sooner.lotId });
	});

	test('an explicit model only uses that model', async () => {
		const user = await createTestUser();
		await grant(user.id, 'deepseek', 10, 1);
		const llama = await grant(user.id, 'llama', 10, 30);
		const r = await aiCredits.reserve(user.id, { model: 'llama', purpose: 'thread', clientRequestId: rid() });
		expect(r.lotId).toBe(llama.lotId);
	});

	test('no balance is a 402 and changes nothing', async () => {
		const user = await createTestUser();
		await expectAiError(aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() }), 'no_balance');
		await grant(user.id, 'deepseek', 1);
		await expectAiError(aiCredits.reserve(user.id, { model: 'llama', purpose: 'thread', clientRequestId: rid() }), 'no_balance');
		expect(await knex('ai_requests').count({ n: '*' }).first()).toEqual({ n: 0 });
	});

	test('expired lots are never spent', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 10);
		await knex('ai_credit_lots').where({ id: lotId }).update({ expires_at: knex.raw('DATE_SUB(NOW(), INTERVAL 1 MINUTE)') });
		await expectAiError(aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() }), 'no_balance');
	});

	test('a repeated client request id is refused', async () => {
		const user = await createTestUser();
		await grant(user.id, 'llama', 10);
		const id = rid();
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: id });
		await aiCredits.settle(r.requestId, {});
		await expectAiError(aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: id }), 'duplicate_request');
		expect((await knex('ai_credit_lots').first()).units_left).toBe(9);
	});

	test('one answer in flight per user', async () => {
		const user = await createTestUser();
		await grant(user.id, 'llama', 10);
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		await expectAiError(aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() }), 'in_flight');
		await aiCredits.settle(r.requestId, {});
		await expect(aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() })).resolves.toBeTruthy();
	});

	test('parallel requests never spend the same last unit', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 1);
		const results = await Promise.allSettled([1, 2, 3, 4].map(() =>
			aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() })));
		expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
		expect((await lot(lotId)).units_left).toBe(0);
	});

	test('settle records usage; release refunds the same lot once', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 5);
		const a = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		await aiCredits.settle(a.requestId, { gateway: 'rapidrouter', promptTokens: 120, completionTokens: 40, costUsd: 0.0000248, provider: 'deepinfra' });
		expect(await knex('ai_requests').where({ id: a.requestId }).first()).toMatchObject({
			status: 'done', prompt_tokens: 120, completion_tokens: 40, cost_usd: '0.00002480', provider: 'deepinfra'
		});

		const b = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		expect((await lot(lotId)).units_left).toBe(3);
		expect(await aiCredits.release(b.requestId, 'failed', { errorCode: 'http_502' })).toBe(true);
		expect(await aiCredits.release(b.requestId, 'failed')).toBe(false);
		expect(await aiCredits.release(a.requestId, 'failed')).toBe(false); // done answers are never refunded
		expect((await lot(lotId)).units_left).toBe(4);
		expect(await knex('ai_requests').where({ id: b.requestId }).first()).toMatchObject({ status: 'failed', error_code: 'http_502' });
		const refunds = await knex('ai_credit_ledger').where({ reason: 'refund' }).select();
		expect(refunds).toEqual([expect.objectContaining({ lot_id: lotId, delta: 1, request_id: b.requestId })]);
	});
});

describe('holds', () => {
	test('hold, claim, and only the owner can claim', async () => {
		const user = await createTestUser();
		const other = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 2);
		const h = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'group_ask', clientRequestId: rid(), hold: true });
		expect(h.holdExpiresAt).toBeGreaterThan(Date.now() / 1000 + 4 * 60);
		expect((await lot(lotId)).units_left).toBe(1);
		const b = await aiCredits.balances(user.id);
		expect(b.models).toEqual([expect.objectContaining({ key: 'llama', units: 1, heldUnits: 1 })]);

		await expectAiError(aiCredits.claimHold(other.id, h.requestId), 'hold_not_found');
		await expect(aiCredits.claimHold(user.id, h.requestId)).resolves.toMatchObject({ requestId: h.requestId, modelKey: 'llama' });
		await expectAiError(aiCredits.claimHold(user.id, h.requestId), 'hold_not_found');
	});

	test('cancel gives the unit back', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 1);
		const h = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'group_ask', clientRequestId: rid(), hold: true });
		await aiCredits.cancelHold(user.id, h.requestId);
		expect((await lot(lotId)).units_left).toBe(1);
		expect((await knex('ai_requests').where({ id: h.requestId }).first()).status).toBe('cancelled');
	});

	test('an expired hold can not be claimed, does not block, and is refunded by releaseStale', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 2);
		const h = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'group_ask', clientRequestId: rid(), hold: true });
		await knex('ai_requests').where({ id: h.requestId }).update({ hold_expires_at: knex.raw('DATE_SUB(NOW(), INTERVAL 1 SECOND)') });
		await expectAiError(aiCredits.claimHold(user.id, h.requestId), 'hold_expired');
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		expect(await aiCredits.releaseStale()).toBe(1);
		expect((await knex('ai_requests').where({ id: h.requestId }).first()).status).toBe('expired');
		expect((await lot(lotId)).units_left).toBe(1); // 2 - hold - running + refund
		await aiCredits.settle(r.requestId, {});
	});

	test('releaseStale refunds requests stuck running', async () => {
		const user = await createTestUser();
		const { lotId } = await grant(user.id, 'llama', 1);
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		expect(await aiCredits.releaseStale()).toBe(0);
		await knex('ai_requests').where({ id: r.requestId }).update({ created_at: knex.raw('DATE_SUB(NOW(), INTERVAL 1 HOUR)') });
		expect(await aiCredits.releaseStale()).toBe(1);
		expect((await lot(lotId)).units_left).toBe(1);
	});
});

describe('expiry, balances, history, deletion', () => {
	test('expireLots zeroes expired lots once and writes expire rows', async () => {
		const user = await createTestUser();
		const old = await grant(user.id, 'llama', 7);
		const live = await grant(user.id, 'llama', 3);
		await knex('ai_credit_lots').where({ id: old.lotId }).update({ expires_at: knex.raw('DATE_SUB(NOW(), INTERVAL 1 DAY)') });
		expect(await aiCredits.expireLots()).toBe(1);
		expect(await aiCredits.expireLots()).toBe(0);
		expect((await lot(old.lotId)).units_left).toBe(0);
		expect((await lot(live.lotId)).units_left).toBe(3);
		expect(await knex('ai_credit_ledger').where({ reason: 'expire' }).first()).toMatchObject({ delta: -7, lot_id: old.lotId });
	});

	test('balances group lots per model with ISO expiries and the Auto order', async () => {
		const user = await createTestUser();
		await grant(user.id, 'llama', 10, 30);
		await grant(user.id, 'llama', 5, 60);
		await grant(user.id, 'deepseek', 2, 3);
		const b = await aiCredits.balances(user.id);
		expect(b.autoOrder).toEqual(['deepseek', 'llama']);
		const llama = b.models.find(m => m.key === 'llama');
		expect(llama).toMatchObject({ units: 15, heldUnits: 0, unit: 'answer' });
		expect(llama.lots).toHaveLength(2);
		const days = (Date.parse(llama.lots[0].expiresAt) - Date.now()) / 86400000;
		expect(days).toBeGreaterThan(29.9);
		expect(days).toBeLessThan(30.1);
	});

	test('history pages newest first with purposes', async () => {
		const user = await createTestUser();
		await grant(user.id, 'llama', 10);
		const r = await aiCredits.reserve(user.id, { model: 'auto', purpose: 'catch_up', clientRequestId: rid() });
		await aiCredits.release(r.requestId, 'failed');
		const page1 = await aiCredits.history(user.id, { limit: 2 });
		expect(page1.hasMore).toBe(true);
		expect(page1.entries.map(e => [e.reason, e.delta, e.purpose])).toEqual([['refund', 1, 'catch_up'], ['spend', -1, 'catch_up']]);
		const page2 = await aiCredits.history(user.id, { limit: 2, before: page1.entries[1].id });
		expect(page2).toMatchObject({ hasMore: false, entries: [expect.objectContaining({ reason: 'grant', delta: 10, purpose: null })] });
	});

	test('account deletion removes every AI row', async () => {
		const user = await createTestUser();
		const keep = await createTestUser();
		await grant(user.id, 'llama', 10);
		await grant(keep.id, 'llama', 10);
		await aiCredits.reserve(user.id, { model: 'auto', purpose: 'thread', clientRequestId: rid() });
		await deleteUser(user.id);
		for (const t of ['ai_credit_lots', 'ai_credit_ledger', 'ai_requests'])
			expect(await knex(t).where({ user_id: user.id }).count({ n: '*' }).first()).toEqual({ n: 0 });
		expect(await knex('ai_credit_lots').where({ user_id: keep.id }).count({ n: '*' }).first()).toEqual({ n: 1 });
	});
});
