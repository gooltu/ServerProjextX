'use strict';

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { createAdmin, createTestUser, createScores, createJewels } = require('./helpers/fixtures');
const { mintAccessToken, mintAdminToken } = require('./helpers/auth');
const config = require('../utils/config');

// Game tab gifts: GET /gifts/catalog, POST /gifts/redeem (controllers/gifts.js) and the admin's
// new kinds (controllers/admingifts.js).

const CARD = { cardId: 'hanuman-leap', name: 'Hanuman\'s Leap', nameDevanagari: 'हनुमान की छलांग', setId: 'ramayana', setName: 'Ramayana', setSize: 8, rarity: 'epic' };
const LLAMA = { modelId: 'llama', name: 'Llama 3.3', maker: 'Meta', modality: 'text', license: 'open', amount: 100, monogram: 'L', validDays: 30, tags: ['Fast'] };

async function insertGift({ kind, reward, minLevel = 0, jewels = [{ jeweltype_id: 3, count: 5 }], ...rest }) {
	const [id] = await knex('gifttasks').insert({
		kind, reward: JSON.stringify(reward), min_level: minLevel, productname: reward.name || 'Pack',
		priority: 1, enabled: true, cash: false, money: 0, total_qty: null, current_qty: null, ...rest
	});
	if (jewels.length) await knex('gifttaskdetails').insert(jewels.map(j => ({ ...j, gifttask_id: id })));
	return id;
}

async function player({ level = 5, jewels = { 0: 10, 1: 10, 3: 20 } } = {}) {
	const user = await createTestUser();
	await createScores(user.id, { level });
	await createJewels(user.id, jewels);
	return { ...user, token: mintAccessToken(user.id) };
}

function redeem(p, giftId, requestId = `req-${Math.random().toString(36).slice(2, 12)}`) {
	return request().post('/gifts/redeem').set('Authorization', `Bearer ${p.token}`).send({ giftId, requestId });
}

async function count(userId, type) {
	const row = await knex('jewels').where({ user_id: userId, jeweltype_id: type }).first('count');
	return row ? row.count : 0;
}

afterEach(() => { config.aiEnabled = false; });

describe('GET /gifts/catalog', () => {

	test('lists new kinds only, with requirements and the caller\'s card progress', async () => {
		const p = await player();
		const pack = await insertGift({ kind: 'currency', reward: { currency: 'diamond', amount: 50 }, priority: 2 });
		const card = await insertGift({ kind: 'story_card', reward: CARD, priority: 1, minLevel: 3 });
		const ai = await insertGift({ kind: 'ai_credit', reward: LLAMA, priority: 3 });
		await knex('gifttasks').insert({ productname: 'Old headphones', priority: 0, enabled: true, total_qty: 1, current_qty: 1 });
		await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 5 }, enabled: false });
		await knex('user_cards').insert([
			{ user_id: p.id, card_id: 'hanuman-leap', set_id: 'ramayana' },
			{ user_id: p.id, card_id: 'hanuman-leap', set_id: 'ramayana' },
			{ user_id: p.id, card_id: 'sita', set_id: 'ramayana' }
		]);

		const res = await request().get('/gifts/catalog').set('Authorization', `Bearer ${p.token}`);
		expect(res.status).toBe(200);
		expect(res.body.gifts.map(g => g.id)).toEqual([card, pack, ai]);
		expect(res.body.gifts[0]).toMatchObject({
			kind: 'story_card', minLevel: 3, requirements: [{ jeweltypeId: 3, count: 5 }], available: true,
			inStock: true, quantityLeft: null, totalQuantity: null, owned: 2, setOwnedCount: 2, reward: CARD
		});
		expect(res.body.gifts[1]).toMatchObject({ kind: 'currency', available: true, reward: { currency: 'diamond', amount: 50 } });
		// AI gifts are "Coming soon" while Jewel AI is off.
		expect(res.body.gifts[2]).toMatchObject({ kind: 'ai_credit', available: false });
	});

	test('an AI gift is available when Jewel AI and its model are on', async () => {
		config.aiEnabled = true;
		const p = await player();
		await insertGift({ kind: 'ai_credit', reward: LLAMA });
		const res = await request().get('/gifts/catalog').set('Authorization', `Bearer ${p.token}`);
		expect(res.body.gifts[0].available).toBe(true);
	});

	test('old apps\' /getGiftTasks no longer lists the new kinds', async () => {
		const p = await player();
		await insertGift({ kind: 'currency', reward: { currency: 'diamond', amount: 50 } });
		const [old] = await knex('gifttasks').insert({ productname: 'Old', priority: 0, enabled: true, total_qty: 1, current_qty: 1 });
		const res = await request().post('/getGiftTasks').set('Authorization', `Bearer ${p.token}`).send({ page: 0 });
		expect(res.body.gifttasks.map(g => g.id)).toEqual([old]);
	});
});

describe('POST /gifts/redeem', () => {

	test('a currency pack spends the jewels and credits diamonds, logged both ways', async () => {
		const p = await player();
		const gift = await insertGift({ kind: 'currency', reward: { currency: 'diamond', amount: 50 }, jewels: [{ jeweltype_id: 3, count: 5 }, { jeweltype_id: 1, count: 4 }] });

		const res = await redeem(p, gift);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ giftId: gift, replay: false, diamonds: 60, coins: 6 });
		expect(await count(p.id, 3)).toBe(15);
		expect(await knex('diamondlog').where({ user_id: p.id }).pluck('count')).toEqual([50]);
		expect(await knex('coinlog').where({ user_id: p.id }).pluck('count')).toEqual([-4]);
		expect(await knex('gift_redemptions').where({ user_id: p.id }).count({ n: '*' }).first()).toEqual({ n: 1 });
	});

	test('a retried requestId returns the first result and spends nothing more', async () => {
		const p = await player();
		const gift = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 7 } });

		const first = await redeem(p, gift, 'same-request-1');
		const again = await redeem(p, gift, 'same-request-1');
		expect(first.body.coins).toBe(17);
		expect(again.status).toBe(200);
		expect(again.body).toMatchObject({ replay: true, coins: 17 });
		expect(await count(p.id, 3)).toBe(15);

		const other = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 } });
		const reused = await redeem(p, other, 'same-request-1');
		expect(reused.status).toBe(409);
		expect(reused.body.code).toBe('request_reused');
	});

	test('two taps at once with the same requestId win once', async () => {
		const p = await player();
		const gift = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 7 } });
		const [a, b] = await Promise.all([redeem(p, gift, 'parallel-req'), redeem(p, gift, 'parallel-req')]);
		expect([a.status, b.status]).toEqual([200, 200]);
		expect(await count(p.id, 1)).toBe(17);
		expect(await count(p.id, 3)).toBe(15);
	});

	test('a story card is added to the collection', async () => {
		const p = await player();
		const gift = await insertGift({ kind: 'story_card', reward: CARD });
		const res = await redeem(p, gift);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ owned: 1, setOwnedCount: 1 });
		expect(await knex('user_cards').where({ user_id: p.id }).first('card_id', 'set_id', 'gift_id'))
			.toEqual({ card_id: 'hanuman-leap', set_id: 'ramayana', gift_id: gift });
	});

	test('rejects below the level, without the jewels, out of stock, or for a disabled gift', async () => {
		const p = await player({ level: 2, jewels: { 3: 4 } });
		const leveled = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 }, minLevel: 3 });
		const costly = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 } });
		const gone = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 }, jewels: [], total_qty: 1, current_qty: 0 });
		const off = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 }, enabled: false });

		expect((await redeem(p, leveled)).body.code).toBe('level_too_low');
		expect((await redeem(p, costly)).body.code).toBe('missing_jewels');
		expect((await redeem(p, gone)).body.code).toBe('sold_out');
		expect((await redeem(p, off)).status).toBe(404);
		expect(await count(p.id, 3)).toBe(4);
		expect(await knex('gift_redemptions').count({ n: '*' }).first()).toEqual({ n: 0 });
	});

	test('limited stock goes down; one-time and weekly caps are enforced', async () => {
		const p = await player({ jewels: { 3: 100 } });
		const stocked = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 }, total_qty: 5, current_qty: 5 });
		await redeem(p, stocked);
		expect((await knex('gifttasks').where({ id: stocked }).first('current_qty')).current_qty).toBe(4);
		let listed = (await request().get('/gifts/catalog').set('Authorization', `Bearer ${p.token}`)).body.gifts;
		expect(listed.find(g => g.id === stocked)).toMatchObject({ quantityLeft: 4, totalQuantity: 5, inStock: true });

		const once = await insertGift({ kind: 'story_card', reward: CARD, repeatable: false });
		expect((await redeem(p, once)).status).toBe(200);
		expect((await redeem(p, once)).body.code).toBe('already_won');

		const capped = await insertGift({ kind: 'currency', reward: { currency: 'coin', amount: 1 }, weekly_cap: 2 });
		expect((await redeem(p, capped)).status).toBe(200);
		expect((await redeem(p, capped)).status).toBe(200);
		expect((await redeem(p, capped)).body.code).toBe('weekly_limit');
		await knex('gift_redemptions').where({ gift_id: capped }).update({ created_at: knex.raw('NOW() - INTERVAL 8 DAY') });
		expect((await redeem(p, capped)).status).toBe(200);
	});

	test('an AI gift is refused while Jewel AI is off, and grants an AI lot when on', async () => {
		const p = await player();
		const gift = await insertGift({ kind: 'ai_credit', reward: LLAMA });
		const off = await redeem(p, gift);
		expect(off.status).toBe(409);
		expect(off.body.code).toBe('not_available');
		expect(await count(p.id, 3)).toBe(20);

		config.aiEnabled = true;
		const res = await redeem(p, gift, 'ai-gift-req-1');
		expect(res.status).toBe(200);
		const lot = await knex('ai_credit_lots').where({ user_id: p.id }).first();
		expect(lot).toMatchObject({ model_key: 'llama', units_left: 100, source: 'gift' });
		expect(lot.source_ref).toBe(`gift:${gift}:${p.id}:ai-gift-req-1`);
	});

	test('rejects a malformed body', async () => {
		const p = await player();
		expect((await request().post('/gifts/redeem').set('Authorization', `Bearer ${p.token}`).send({ giftId: '1', requestId: 'abcdefgh' })).status).toBe(400);
		expect((await request().post('/gifts/redeem').set('Authorization', `Bearer ${p.token}`).send({ giftId: 1, requestId: 'short' })).status).toBe(400);
		expect((await request().post('/gifts/redeem').set('Authorization', `Bearer ${p.token}`).send({ giftId: 1, requestId: { $gt: '' } })).status).toBe(400);
	});
});

describe('admin: new gift kinds', () => {

	async function adminToken() {
		const admin = await createAdmin();
		return mintAdminToken(admin.id);
	}

	test('creates a currency pack with unlimited stock and a default name', async () => {
		const token = await adminToken();
		const res = await request().post('/admin/gifts').set('Authorization', `Bearer ${token}`).send({
			kind: 'currency', reward: { currency: 'diamond', amount: 25 }, min_level: 2, priority: 1, enabled: true,
			jewels: [{ jeweltype_id: 3, count: 10 }]
		});
		expect(res.status).toBe(200);
		expect(res.body.gift).toMatchObject({
			kind: 'currency', productname: '25 diamonds', min_level: 2, total_qty: null, current_qty: null,
			repeatable: true, reward: { currency: 'diamond', amount: 25 }
		});

		const update = await request().put(`/admin/gifts/${res.body.gift.id}`).set('Authorization', `Bearer ${token}`).send({
			kind: 'currency', reward: { currency: 'diamond', amount: 30 }, min_level: 2, priority: 1, enabled: true,
			jewels: [{ jeweltype_id: 3, count: 10 }], expected_current_qty: null
		});
		expect(update.status).toBe(200);
		expect(update.body.gift.productname).toBe('30 diamonds');

		const changeKind = await request().put(`/admin/gifts/${res.body.gift.id}`).set('Authorization', `Bearer ${token}`).send({
			kind: 'story_card', reward: CARD, min_level: 2, priority: 1, enabled: true,
			jewels: [{ jeweltype_id: 3, count: 10 }], expected_current_qty: null
		});
		expect(changeKind.status).toBe(400);
	});

	test('validates rewards per kind', async () => {
		const token = await adminToken();
		const base = { min_level: 0, priority: 1, enabled: true, jewels: [{ jeweltype_id: 3, count: 1 }] };
		const post = body => request().post('/admin/gifts').set('Authorization', `Bearer ${token}`).send({ ...base, ...body });

		expect((await post({ kind: 'story_card', reward: { ...CARD, rarity: 'mythic' } })).body.message).toMatch(/rarity/);
		expect((await post({ kind: 'ai_credit', reward: { ...LLAMA, modelId: 'kling' } })).body.message).toMatch(/modelId/);
		expect((await post({ kind: 'ai_credit', reward: { ...LLAMA, unit: 'credits' } })).body.message).toMatch(/unit/);
		expect((await post({ kind: 'ai_credit', reward: { ...LLAMA, modality: 'image' } })).body.message).toMatch(/modality/);
		expect((await post({ kind: 'currency', reward: { currency: 'gold', amount: 1 } })).body.message).toMatch(/currency/);
		expect((await post({ kind: 'nft', reward: {} })).body.message).toMatch(/kind/);

		const ok = await post({ kind: 'ai_credit', reward: LLAMA });
		expect(ok.status).toBe(200);
		expect(ok.body.gift.reward).toMatchObject({ unit: 'answers', tags: ['Fast'] });
	});
});

describe('testing a gift before it goes live', () => {

	async function admin() {
		const a = await createAdmin();
		return { id: a.id, token: mintAdminToken(a.id) };
	}

	const as = (a, method, path) => request()[method](`/admin${path}`).set('Authorization', `Bearer ${a.token}`);

	function catalogIds(p) {
		return request().get('/gifts/catalog').set('Authorization', `Bearer ${p.token}`).then(r => r.body.gifts.map(g => g.id));
	}

	async function createPack(a, body = {}) {
		const res = await as(a, 'post', '/gifts').send({
			kind: 'currency', reward: { currency: 'diamond', amount: 25 }, min_level: 0, priority: 1,
			jewels: [{ jeweltype_id: 3, count: 5 }], ...body
		});
		expect(res.status).toBe(200);
		return res.body.gift;
	}

	test('a new gift is a draft nobody sees; testing shows it only to its testers; live to everyone', async () => {
		const a = await admin();
		const gift = await createPack(a, { enabled: true });
		expect(gift).toMatchObject({ status: 'draft', enabled: false, testers: 0, won: 0 });

		const tester = await player();
		const other = await player();
		expect(await catalogIds(tester)).toEqual([]);
		expect((await redeem(tester, gift.id)).status).toBe(404);

		expect((await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [tester.id] })).status).toBe(200);
		// Still a draft: being a tester isn't enough.
		expect(await catalogIds(tester)).toEqual([]);

		const testing = await as(a, 'put', `/gifts/${gift.id}/status`).send({ status: 'testing' });
		expect(testing.body.gift).toMatchObject({ status: 'testing', enabled: false, testers: 1 });
		const cat = await request().get('/gifts/catalog').set('Authorization', `Bearer ${tester.token}`);
		expect(cat.body.gifts).toEqual([expect.objectContaining({ id: gift.id, testing: true })]);
		expect(await catalogIds(other)).toEqual([]);
		expect((await redeem(other, gift.id)).status).toBe(404);
		expect((await redeem(tester, gift.id)).status).toBe(200);

		const live = await as(a, 'put', `/gifts/${gift.id}/status`).send({ status: 'live' });
		expect(live.body.gift).toMatchObject({ status: 'live', enabled: true });
		expect(await catalogIds(other)).toEqual([gift.id]);
		const liveCat = await request().get('/gifts/catalog').set('Authorization', `Bearer ${tester.token}`);
		expect(liveCat.body.gifts[0].testing).toBeUndefined();

		// Unpublish: back to testing, gone for everyone else.
		await as(a, 'put', `/gifts/${gift.id}/status`).send({ status: 'testing' });
		expect(await catalogIds(other)).toEqual([]);
		await as(a, 'put', `/gifts/${gift.id}/status`).send({ status: 'disabled' });
		expect(await catalogIds(tester)).toEqual([]);

		const logs = await knex('adminlogs').where({ action: 'gift_status' }).pluck('payload');
		expect(logs.map(l => (typeof l === 'string' ? JSON.parse(l) : l).after)).toEqual(['testing', 'live', 'testing', 'disabled']);
	});

	test('a full replace never changes the status; the old enabled toggle maps to live/disabled', async () => {
		const a = await admin();
		const gift = await createPack(a);
		const put = await as(a, 'put', `/gifts/${gift.id}`).send({
			kind: 'currency', reward: { currency: 'diamond', amount: 30 }, min_level: 0, priority: 1, enabled: true,
			jewels: [{ jeweltype_id: 3, count: 5 }], expected_current_qty: null
		});
		expect(put.body.gift).toMatchObject({ status: 'draft', enabled: false });

		expect((await as(a, 'put', `/gifts/${gift.id}/enabled`).send({ enabled: true })).body.gift.status).toBe('live');
		expect((await as(a, 'put', `/gifts/${gift.id}/enabled`).send({ enabled: false })).body.gift.status).toBe('disabled');
	});

	test('product gifts are only live or disabled; status is validated', async () => {
		const a = await admin();
		const [old] = await knex('gifttasks').insert({ productname: 'Old', priority: 0, enabled: true, total_qty: 1, current_qty: 1 });
		expect((await as(a, 'put', `/gifts/${old}/status`).send({ status: 'testing' })).status).toBe(400);
		expect((await as(a, 'put', `/gifts/${old}/status`).send({ status: 'disabled' })).body.gift).toMatchObject({ status: 'disabled', enabled: false });
		expect((await as(a, 'put', `/gifts/${old}/status`).send({ status: 'published' })).status).toBe(400);
		expect((await as(a, 'put', '/gifts/999999/status').send({ status: 'live' })).status).toBe(404);
		expect((await as(a, 'get', `/gifts/${old}/testers`)).status).toBe(400);
	});

	test('only test accounts can be testers', async () => {
		const a = await admin();
		const gift = await createPack(a);
		const real = await createTestUser({ phone: 919812345678 });
		const tester = await player();

		const refused = await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [tester.id, real.id] });
		expect(refused.status).toBe(403);
		expect((await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [999999] })).status).toBe(404);
		expect((await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [tester.id, tester.id] })).status).toBe(400);

		const ok = await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [tester.id] });
		expect(ok.body.testers).toEqual([expect.objectContaining({
			user_id: tester.id, state: expect.objectContaining({ level: 5, reward: { currency: 'diamond', amount: 10 } })
		})]);
		expect((await as(a, 'get', `/gifts/${gift.id}/testers`)).body.testers).toHaveLength(1);
		expect((await as(a, 'put', `/gifts/${gift.id}/testers`).send({ user_ids: [] })).body.testers).toEqual([]);
	});

	test('a test redeem on a draft spends and credits like the app, and reports before and after', async () => {
		const a = await admin();
		const gift = await createPack(a, { total_qty: 3, current_qty: 3 });
		const tester = await player();

		const res = await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'admin-test-1' });
		expect(res.status).toBe(200);
		expect(res.body.result).toEqual({ ok: true, replay: false });
		expect(res.body.before.reward).toEqual({ currency: 'diamond', amount: 10 });
		expect(res.body.after.reward).toEqual({ currency: 'diamond', amount: 35 });
		expect(res.body.before.jewels.find(j => j.jeweltype_id === 3).count).toBe(20);
		expect(res.body.after.jewels.find(j => j.jeweltype_id === 3).count).toBe(15);
		expect(res.body.gift).toMatchObject({ status: 'draft', current_qty: 2, won: 1, test_wins: 1, won_week: 1 });

		const again = await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'admin-test-1' });
		expect(again.body.result).toEqual({ ok: true, replay: true });
		expect(again.body.after.reward.amount).toBe(35);

		const log = await knex('adminlogs').where({ action: 'gift_test_redeem' }).first('target_user_id');
		expect(log.target_user_id).toBe(tester.id);
	});

	test('a test redeem reports the app\'s error codes and refuses real or disabled cases', async () => {
		const a = await admin();
		const gift = await createPack(a, { min_level: 9 });
		const tester = await player();
		const low = await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'admin-test-2' });
		expect(low.status).toBe(200);
		expect(low.body.result).toMatchObject({ ok: false, status: 403, code: 'level_too_low' });
		expect(low.body.after).toEqual(low.body.before);

		const bad = await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'x' });
		expect(bad.body.result).toMatchObject({ ok: false, code: 'bad_input' });

		const real = await createTestUser({ phone: 919812345679 });
		expect((await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: real.id, request_id: 'admin-test-3' })).status).toBe(403);

		await as(a, 'put', `/gifts/${gift.id}/status`).send({ status: 'disabled' });
		const off = await as(a, 'post', `/gifts/${gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'admin-test-4' });
		expect(off.body.result).toMatchObject({ ok: false, code: 'not_found' });
	});

	test('a test redeem of an AI gift reports the units credited', async () => {
		config.aiEnabled = true;
		const a = await admin();
		const res = await as(a, 'post', '/gifts').send({ kind: 'ai_credit', reward: LLAMA, min_level: 0, priority: 1, jewels: [{ jeweltype_id: 3, count: 1 }] });
		const tester = await player();
		const tr = await as(a, 'post', `/gifts/${res.body.gift.id}/testRedeem`).send({ user_id: tester.id, request_id: 'admin-ai-test' });
		expect(tr.body.before.reward).toEqual({ modelId: 'llama', unit: 'answers', amount: 0 });
		expect(tr.body.after.reward).toEqual({ modelId: 'llama', unit: 'answers', amount: 100 });
	});

	test('reorders priorities and lists AI models for the picker', async () => {
		const a = await admin();
		const one = await createPack(a);
		const two = await createPack(a);
		const res = await as(a, 'put', '/gifts/order').send({ ids: [two.id, one.id] });
		expect(res.status).toBe(200);
		expect(res.body.gifts.map(g => [g.id, g.priority])).toEqual([[two.id, 10], [one.id, 20]]);
		expect((await as(a, 'put', '/gifts/order').send({ ids: [one.id, 999999] })).status).toBe(400);
		expect((await as(a, 'put', '/gifts/order').send({ ids: [one.id, one.id] })).status).toBe(400);

		const models = await as(a, 'get', '/aiModels');
		expect(models.body.aiEnabled).toBe(false);
		expect(models.body.models).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'llama', modality: 'text', available: true })]));
	});
});
