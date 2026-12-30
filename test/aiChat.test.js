'use strict';

// Jewel AI HTTP endpoints (routes/ai.js, controllers/ai.js, controllers/adminai.js). The gateway
// call is mocked; its own tests are in aiGateway.test.js. The error classes stay real.

jest.mock('../utils/aiGateway', () => {
	const actual = jest.requireActual('../utils/aiGateway');
	return { ...actual, isConfigured: jest.fn(() => true), streamChat: jest.fn() };
});

const http = require('http');
const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { pollUntil } = require('./helpers/poll');
const { mintAccessToken, mintAdminToken } = require('./helpers/auth');
const { createTestUser, createAdmin } = require('./helpers/fixtures');
const aiGateway = require('../utils/aiGateway');
const aiCredits = require('../utils/aiCredits');
const config = require('../utils/config');
const controller = require('../controllers');

let seq = 0;
const rid = () => `test-${Date.now()}-${++seq}`;

beforeAll(() => { config.aiEnabled = true; });
afterAll(() => { config.aiEnabled = false; });
beforeEach(async () => {
	await require('../routes/ai').resetRateLimits();
	controller.ai._reset();
	aiGateway.streamChat.mockReset();
	aiGateway.isConfigured.mockReturnValue(true);
});

async function player(grants = { llama: 10 }) {
	const user = await createTestUser();
	for (const [modelKey, units] of Object.entries(grants))
		await aiCredits.grant(null, user.id, { modelKey, units, validDays: 30, source: 'gift', sourceRef: `g${++seq}` });
	return user;
}

const auth = (user) => ({ Authorization: `Bearer ${mintAccessToken(user.id)}` });

function events(text) {
	return text.split('\n\n').filter(b => b.startsWith('event:')).map(b => {
		const [e, d] = b.split('\n');
		return { event: e.slice(7), data: JSON.parse(d.slice(6)) };
	});
}

function replyWith(pieces, usage = { promptTokens: 50, completionTokens: 5, costUsd: 0.0000066 }) {
	aiGateway.streamChat.mockImplementationOnce(async (model, messages, opts) => {
		for (const p of pieces) opts.onDelta(p);
		return { text: pieces.join(''), usage, provider: 'deepinfra', gatewayRequestId: 'req_1', gatewayModel: model.ids.rapidrouter, finishReason: 'stop' };
	});
}

function chat(user, body) {
	return request().post('/ai/chat').set(auth(user)).send({ requestId: rid(), purpose: 'thread', model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...body });
}

async function unitsLeft(userId) {
	const r = await knex('ai_credit_lots').where({ user_id: userId }).sum({ n: 'units_left' }).first();
	return Number(r.n);
}

describe('guards', () => {
	test('off unless AI_ENABLED, and the JWT is required', async () => {
		const user = await player();
		config.aiEnabled = false;
		const off = await request().get('/ai/wallet').set(auth(user));
		expect(off.status).toBe(503);
		expect(off.body.code).toBe('ai_disabled');
		config.aiEnabled = true;
		expect((await request().get('/ai/wallet')).status).toBe(401);
	});
});

describe('models and wallet', () => {
	test('GET /ai/models lists the catalog without gateway ids or prices', async () => {
		const user = await player();
		const res = await request().get('/ai/models').set(auth(user));
		expect(res.status).toBe(200);
		expect(res.body.models).toEqual(expect.arrayContaining([
			{ key: 'llama', name: 'Llama', maker: 'Meta', kind: 'chat', tier: 'fast', unit: 'answer', available: true, documents: true }
		]));
		expect(JSON.stringify(res.body)).not.toMatch(/meta-llama|priceGuard|expectedUsd/);
	});

	test('GET /ai/wallet and /ai/wallet/history', async () => {
		const user = await player({ llama: 10, deepseek: 3 });
		const w = await request().get('/ai/wallet').set(auth(user));
		expect(w.body.models.map(m => [m.key, m.units])).toEqual(expect.arrayContaining([['llama', 10], ['deepseek', 3]]));
		const h = await request().get('/ai/wallet/history?limit=1').set(auth(user));
		expect(h.body).toMatchObject({ hasMore: true, entries: [expect.objectContaining({ reason: 'grant' })] });
	});
});

describe('POST /ai/chat', () => {
	test('streams meta, deltas and done, spends 1 unit and records the cost', async () => {
		const user = await player({ llama: 10 });
		replyWith(['Hello', ' there']);
		const res = await chat(user, { messages: [{ role: 'user', content: 'Say hello' }] });
		expect(res.status).toBe(200);
		expect(res.headers['content-type']).toMatch(/text\/event-stream/);
		const ev = events(res.text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'delta', 'delta', 'done']);
		expect(ev[0].data).toMatchObject({ model: 'llama', units: 1 });
		expect(ev[1].data).toEqual({ t: 'Hello' });
		expect(ev[3].data).toMatchObject({ model: 'llama', spent: 1, balance: [expect.objectContaining({ key: 'llama', units: 9 })] });

		const [model, messages, opts] = aiGateway.streamChat.mock.calls[0];
		expect(model.key).toBe('llama');
		expect(messages[0].role).toBe('system');
		expect(messages[1]).toEqual({ role: 'user', content: 'Say hello' });
		expect(opts.userId).toBe(user.id);

		const row = await knex('ai_requests').where({ id: ev[0].data.requestId }).first();
		expect(row).toMatchObject({ status: 'done', prompt_tokens: 50, completion_tokens: 5, cost_usd: '0.00000660', cost_estimated: 0, provider: 'deepinfra', gateway: 'rapidrouter' });
		expect(await unitsLeft(user.id)).toBe(9);
	});

	test('no balance: 402 JSON, the gateway is never called', async () => {
		const user = await player({});
		const res = await chat(user);
		expect(res.status).toBe(402);
		expect(res.body).toMatchObject({ error: true, code: 'no_balance' });
		expect(aiGateway.streamChat).not.toHaveBeenCalled();
	});

	test('bad input is refused before anything is held', async () => {
		const user = await player();
		expect((await chat(user, { requestId: 'x' })).status).toBe(400);
		expect((await chat(user, { purpose: 'nope' })).status).toBe(400);
		expect((await chat(user, { model: 'gpt-9' })).body.code).toBe('unknown_model');
		expect((await chat(user, { messages: [{ role: 'user', content: 'x'.repeat(7999) }] })).status).toBe(413);
		expect(await knex('ai_requests').count({ n: '*' }).first()).toEqual({ n: 0 });
	});

	test('a gateway failure sends an error event and gives the unit back', async () => {
		const user = await player({ llama: 1 });
		aiGateway.streamChat.mockImplementationOnce(async (m, msgs, opts) => {
			opts.onDelta('Par');
			throw Object.assign(new aiGateway.GatewayError(502, 'upstream_error', 'boom'), { partialText: 'Par' });
		});
		const ev = events((await chat(user)).text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'delta', 'error']);
		expect(ev[2].data).toEqual({ code: 'model_unavailable', refunded: true });
		expect(await unitsLeft(user.id)).toBe(1);
		expect((await knex('ai_requests').first()).status).toBe('failed');
	});

	test('a 402 from the gateway pauses that tier: the next ask answers "resting" and is refunded', async () => {
		const user = await player({ llama: 3 });
		aiGateway.streamChat.mockRejectedValueOnce(new aiGateway.GatewayError(402, 'key_cap_reached', 'cap'));
		const first = events((await chat(user)).text);
		expect(first[first.length - 1]).toEqual({ event: 'error', data: { code: 'resting', refunded: true } });
		const second = await chat(user);
		expect(second.status).toBe(503);
		expect(second.body.code).toBe('resting');
		expect(aiGateway.streamChat).toHaveBeenCalledTimes(1);
		expect(await unitsLeft(user.id)).toBe(3);
	});

	test('an unconfigured gateway refunds and answers 503', async () => {
		const user = await player({ llama: 1 });
		aiGateway.isConfigured.mockReturnValue(false);
		const res = await chat(user);
		expect(res.status).toBe(503);
		expect(await unitsLeft(user.id)).toBe(1);
	});

	test('a repeated requestId never spends twice', async () => {
		const user = await player({ llama: 5 });
		replyWith(['ok']);
		const id = rid();
		await chat(user, { requestId: id });
		const again = await chat(user, { requestId: id });
		expect(again.status).toBe(409);
		expect(again.body).toMatchObject({ code: 'duplicate_request', status: 'done' });
		expect(await unitsLeft(user.id)).toBe(4);
	});

	test('six asks a minute per player, then 429', async () => {
		const user = await player({ llama: 20 });
		for (let i = 0; i < 6; i++) {
			replyWith(['ok']);
			expect((await chat(user)).status).toBe(200);
		}
		const res = await chat(user);
		expect(res.status).toBe(429);
		expect(res.body.code).toBe('rate_limited');
		expect(await unitsLeft(user.id)).toBe(14);
	});

	test('busy when the server-wide in-flight limit is reached', async () => {
		const user = await player();
		const saved = config.aiMaxInflight;
		config.aiMaxInflight = 0;
		try {
			const res = await chat(user);
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('busy');
		} finally {
			config.aiMaxInflight = saved;
		}
	});
});

describe('cancel (the app closes the stream)', () => {
	let server;
	beforeAll(done => { server = require('../app').listen(0, done); });
	afterAll(done => { server.close(done); });

	function hangUpAfterFirstDelta(user) {
		return new Promise((resolve, reject) => {
			const body = JSON.stringify({ requestId: rid(), purpose: 'thread', model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
			const req = http.request({
				port: server.address().port, path: '/ai/chat', method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...auth(user) }
			}, res => {
				res.on('data', chunk => {
					if (String(chunk).includes('event: delta')) { req.destroy(); resolve(); }
				});
			});
			req.on('error', () => {});
			req.write(body);
			req.end();
			setTimeout(() => reject(new Error('no delta')), 3000);
		});
	}

	function waitForAbort(text) {
		aiGateway.streamChat.mockImplementationOnce((m, msgs, opts) => new Promise((resolve, reject) => {
			opts.onDelta(text);
			opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
		}));
	}

	test('early: the unit comes back', async () => {
		const user = await player({ llama: 2 });
		waitForAbort('Hi');
		await hangUpAfterFirstDelta(user);
		await pollUntil(async () => (await knex('ai_requests').first('status')).status === 'cancelled');
		expect(await unitsLeft(user.id)).toBe(2);
	});

	test('after most of an answer: it counts', async () => {
		const user = await player({ llama: 2 });
		waitForAbort('word '.repeat(200));
		await hangUpAfterFirstDelta(user);
		await pollUntil(async () => (await knex('ai_requests').first('status')).status === 'done');
		expect(await unitsLeft(user.id)).toBe(1);
		expect((await knex('ai_requests').first('cost_estimated')).cost_estimated).toBe(1);
	});
});

describe('group holds', () => {
	test('hold, then answer with the hold', async () => {
		const user = await player({ llama: 2 });
		const hold = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'group_ask', model: 'auto' });
		expect(hold.status).toBe(200);
		expect(hold.body).toMatchObject({ model: 'llama', units: 1 });
		expect(await unitsLeft(user.id)).toBe(1);

		replyWith(['Meet at 6']);
		const res = await chat(user, {
			purpose: 'group_ask', holdId: hold.body.holdId, messages: undefined,
			question: 'when do we meet?', context: { messages: [{ sender: 'Asha', text: 'Let us meet at 6' }] }
		});
		const ev = events(res.text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'delta', 'done']);
		expect(ev[0].data.requestId).toBe(hold.body.holdId);
		expect(aiGateway.streamChat.mock.calls[0][1][1].content).toContain('Asha: Let us meet at 6');
		expect(await unitsLeft(user.id)).toBe(1);
	});

	test('a 1:1 ask holds and answers with direct_ask and its own prompt', async () => {
		const user = await player({ llama: 2 });
		const hold = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'direct_ask', model: 'auto' });
		expect(hold.status).toBe(200);
		expect(await unitsLeft(user.id)).toBe(1);

		replyWith(['Sunday']);
		const res = await chat(user, {
			purpose: 'direct_ask', holdId: hold.body.holdId, messages: undefined,
			question: 'which day?', context: { messages: [{ sender: 'Ravi', text: 'Sat or Sun?' }] }
		});
		expect(events(res.text).map(e => e.event)).toEqual(['meta', 'delta', 'done']);
		const prompt = aiGateway.streamChat.mock.calls[0][1];
		expect(prompt[0].content).toContain('one-to-one chat');
		expect(prompt[1].content).toContain('Ravi: Sat or Sun?');
		expect(await unitsLeft(user.id)).toBe(1);
	});

	test('holds are only for asks shared in a chat', async () => {
		const user = await player({ llama: 1 });
		const hold = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'private_ask' });
		expect(hold.status).toBe(400);
		expect(hold.body.code).toBe('bad_purpose');
		expect(await unitsLeft(user.id)).toBe(1);
	});

	test('no balance: the hold is refused, so nothing is sent to the group', async () => {
		const user = await player({});
		const hold = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'group_ask' });
		expect(hold.status).toBe(402);
		expect(hold.body.code).toBe('no_balance');
	});

	test('cancel gives it back; another user can not use or cancel it', async () => {
		const user = await player({ llama: 1 });
		const other = await player({ llama: 1 });
		const hold = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'group_ask' });
		const stolen = await chat(other, { purpose: 'group_ask', holdId: hold.body.holdId, question: 'q' });
		expect(stolen.status).toBe(404);
		expect((await request().delete(`/ai/holds/${hold.body.holdId}`).set(auth(other))).status).toBe(404);
		const del = await request().delete(`/ai/holds/${hold.body.holdId}`).set(auth(user));
		expect(del.status).toBe(200);
		expect(await unitsLeft(user.id)).toBe(1);
		expect(aiGateway.streamChat).not.toHaveBeenCalled();
	});

	test('holds are only for group asks', async () => {
		const user = await player();
		const res = await request().post('/ai/holds').set(auth(user)).send({ requestId: rid(), purpose: 'thread' });
		expect(res.status).toBe(400);
	});
});

describe('admin grants', () => {
	test('grant and view, with an adminlogs row', async () => {
		const admin = await createAdmin();
		const user = await createTestUser();
		const adminAuth = { Authorization: `Bearer ${mintAdminToken(admin.id)}` };
		const res = await request().post(`/admin/users/${user.id}/aiCredits`).set(adminAuth).send({ modelKey: 'llama', units: 25, validDays: 14, note: 'support' });
		expect(res.status).toBe(200);
		expect(res.body.models).toEqual([expect.objectContaining({ key: 'llama', units: 25 })]);
		const log = await knex('adminlogs').where({ action: 'ai_credits_grant' }).first();
		expect(log).toMatchObject({ admin_id: admin.id, target_user_id: user.id });
		expect(await knex('ai_credit_lots').first()).toMatchObject({ source: 'admin', source_ref: `adminlogs:${log.id}` });

		const view = await request().get(`/admin/users/${user.id}/aiCredits`).set(adminAuth);
		expect(view.body.history).toEqual([expect.objectContaining({ reason: 'grant', delta: 25 })]);

		expect((await request().post(`/admin/users/${user.id}/aiCredits`).set(adminAuth).send({ modelKey: 'x', units: 1, validDays: 1 })).status).toBe(400);
		expect((await request().post(`/admin/users/${user.id}/aiCredits`).send({ modelKey: 'llama', units: 1, validDays: 1 })).status).toBe(401);
	});
});
