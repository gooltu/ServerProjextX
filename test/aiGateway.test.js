'use strict';

// The gateway client (utils/aiGateway.js) against a fake fetch (__mocks__/node-fetch.js).

const { Readable } = require('stream');
const fetch = require('node-fetch');
const config = require('../utils/config');
const aiGateway = require('../utils/aiGateway');
const { MODELS } = require('../utils/aiCatalog');

const llama = MODELS.llama;

function sse(events, { splitAt } = {}) {
	let text = events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
	let chunks = splitAt ? [text.slice(0, splitAt), text.slice(splitAt)] : [text];
	return {
		ok: true, status: 200,
		headers: { get: (h) => (h.toLowerCase() === 'x-request-id' ? 'req_abc' : null) },
		body: Readable.from(chunks.map(c => Buffer.from(c)))
	};
}

function errorResponse(status, body) {
	return { ok: false, status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) };
}

const delta = (content, extra = {}) => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }], ...extra });

let saved;
beforeEach(() => {
	saved = { key: config.aiKeyChatFast, gw: config.aiGateway };
	config.aiKeyChatFast = 'sk-test-fast';
	config.aiGateway = 'rapidrouter';
	fetch.mockReset();
});
afterEach(() => {
	config.aiKeyChatFast = saved.key;
	config.aiGateway = saved.gw;
});

test('streams deltas and reads usage.cost from the closing chunk', async () => {
	fetch.mockResolvedValueOnce(sse([
		delta('Nam', { provider: 'deepinfra' }), delta('aste'),
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
		{ choices: [], usage: { prompt_tokens: 18, completion_tokens: 3, cost: 0.0000028 } },
		'[DONE]'
	], { splitAt: 37 }));
	const pieces = [];
	const out = await aiGateway.streamChat(llama, [{ role: 'user', content: 'hi' }], { userId: 987654321, onDelta: t => pieces.push(t) });
	expect(pieces).toEqual(['Nam', 'aste']);
	expect(out).toMatchObject({
		text: 'Namaste', provider: 'deepinfra', gatewayRequestId: 'req_abc', finishReason: 'stop',
		gatewayModel: 'meta-llama/llama-3.3-70b-instruct',
		usage: { promptTokens: 18, completionTokens: 3, costUsd: 0.0000028 }
	});

	const [url, init] = fetch.mock.calls[0];
	expect(url).toBe('https://rapidrouter.ai/api/v1/chat/completions');
	expect(init.headers.Authorization).toBe('Bearer sk-test-fast');
	const body = JSON.parse(init.body);
	expect(body).toMatchObject({
		model: 'meta-llama/llama-3.3-70b-instruct', max_tokens: 1000, stream: true,
		stream_options: { include_usage: true }, provider: { max_price: { prompt: 0.15, completion: 0.5 } }
	});
	expect(body.user).toMatch(/^u_[0-9a-f]{24}$/);
	expect(body.user).not.toContain('987654321');
	expect(body.user).toBe(aiGateway.anonymousUser(987654321));
});

test('closes the connection when done (the signal is aborted after a normal finish)', async () => {
	fetch.mockResolvedValueOnce(sse([delta('ok'), '[DONE]']));
	await aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} });
	expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
});

test('a stream that goes quiet times out as 504, keeping the partial text', async () => {
	const saved = { ...aiGateway.TIMEOUTS };
	aiGateway.TIMEOUTS.idleMs = 50;
	try {
		fetch.mockImplementationOnce(async (url, init) => {
			const body = new Readable({ read() {} });
			body.push(Buffer.from(`data: ${JSON.stringify(delta('Hel'))}\n\n`));
			init.signal.addEventListener('abort', () => body.destroy(Object.assign(new Error('The user aborted a request.'), { name: 'AbortError', type: 'aborted' })));
			return { ok: true, status: 200, headers: { get: () => null }, body };
		});
		await expect(aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} }))
			.rejects.toMatchObject({ status: 504, code: 'gateway_timeout', partialText: 'Hel' });
	} finally {
		Object.assign(aiGateway.TIMEOUTS, saved);
	}
});

test('the caller aborting gives an AbortError, not a timeout', async () => {
	fetch.mockImplementationOnce(async (url, init) => {
		const body = new Readable({ read() {} });
		init.signal.addEventListener('abort', () => body.destroy(Object.assign(new Error('aborted'), { name: 'AbortError', type: 'aborted' })));
		return { ok: true, status: 200, headers: { get: () => null }, body };
	});
	const outer = new AbortController();
	const p = aiGateway.streamChat(llama, [], { userId: 1, signal: outer.signal, onDelta: () => {} });
	setTimeout(() => outer.abort(), 20);
	await expect(p).rejects.toMatchObject({ name: 'AbortError' });
});

test('the OpenRouter flavour sends no RapidRouter-only provider field', () => {
	config.aiGateway = 'openrouter';
	const body = aiGateway.buildBody(llama, [], 1);
	expect(body.provider).toBeUndefined();
	expect(body.model).toBe('meta-llama/llama-3.3-70b-instruct');
});

test('HTTP errors become GatewayError with the gateway code', async () => {
	fetch.mockResolvedValueOnce(errorResponse(402, { ok: false, error: { code: 'key_cap_reached', message: 'cap' } }));
	await expect(aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} }))
		.rejects.toMatchObject({ name: 'Error', status: 402, code: 'key_cap_reached' });
});

test('an error event mid-stream keeps the partial text', async () => {
	fetch.mockResolvedValueOnce(sse([delta('Hal'), { error: { code: 'upstream_error', message: 'boom' } }]));
	await expect(aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} }))
		.rejects.toMatchObject({ status: 502, code: 'upstream_error', partialText: 'Hal' });
});

test('a network failure does not leak the URL', async () => {
	fetch.mockRejectedValueOnce(Object.assign(new Error('request to https://rapidrouter.ai/api/v1/chat/completions failed'), { type: 'system', code: 'ECONNREFUSED' }));
	const err = await aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} }).catch(e => e);
	expect(err).toMatchObject({ status: 503, code: 'gateway_unreachable' });
	expect(err.message).not.toContain('rapidrouter');
});

test('without a key it refuses before calling anything', async () => {
	config.aiKeyChatFast = null;
	expect(aiGateway.isConfigured(llama)).toBe(false);
	await expect(aiGateway.streamChat(llama, [], { userId: 1, onDelta: () => {} })).rejects.toBeInstanceOf(aiGateway.NotConfiguredError);
	expect(fetch).not.toHaveBeenCalled();
});

test('sseData handles CRLF, comments and multi-line data', async () => {
	const body = Readable.from([Buffer.from(': ping\r\n\r\ndata: a\r\ndata: b\r\n\r\ndata: c')]);
	const out = [];
	for await (const d of aiGateway.sseData(body)) out.push(d);
	expect(out).toEqual(['a\nb', 'c']);
});

test('getBalanceInr reads data.balance_inr', async () => {
	fetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, data: { balance_inr: 480.5 } }) });
	await expect(aiGateway.getBalanceInr()).resolves.toBe(480.5);
	expect(fetch.mock.calls[0][0]).toBe('https://rapidrouter.ai/api/v1/credits');
});
