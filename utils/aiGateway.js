'use strict';

// The only module that talks to the AI gateway (RapidRouter by default; any OpenAI-compatible
// gateway such as OpenRouter by AI_GATEWAY / AI_GATEWAY_BASE_URL). It holds the keys, which never
// leave the server. Phase 1: streamed chat completions.
//
// RapidRouter specifics (rapidrouter.ai/docs, checked 2026-12-28):
// - stream_options.include_usage gives a last chunk with empty choices and usage.cost in USD.
// - provider.max_price (USD per 1M tokens) skips routes dearer than the model's price guard.
// - `user` should be a stable anonymous id, never a phone or name.
// - Errors use { ok: false, error: { code, message } }. 402 = out of balance / key cap.

let crypto = require('crypto');
let fetch = require('node-fetch');

let config = require('./config');

class GatewayError extends Error {
	constructor(status, code, message) {
		super(message || code);
		this.status = status;
		this.code = code;
	}
}

class NotConfiguredError extends Error {}

function keyFor(model) {
	return model.tier === 'smart' ? config.aiKeyChatSmart : config.aiKeyChatFast;
}

function isConfigured(model) {
	return Boolean(keyFor(model) && config.aiUserHashSecret && model.ids[config.aiGateway]);
}

// Same value for the same user on every request, and not reversible to the user id.
function anonymousUser(userId) {
	return 'u_' + crypto.createHmac('sha256', config.aiUserHashSecret).update(String(userId)).digest('hex').slice(0, 24);
}

function buildBody(model, messages, userId, maxOutputTokens) {
	let body = {
		model: model.ids[config.aiGateway],
		messages,
		max_tokens: maxOutputTokens || model.caps.maxOutputTokens,
		stream: true,
		stream_options: { include_usage: true },
		user: anonymousUser(userId)
	};
	if (config.aiGateway === 'rapidrouter' && model.priceGuard)
		body.provider = { max_price: { prompt: model.priceGuard.prompt, completion: model.priceGuard.completion } };
	return body;
}

async function errorFromResponse(res) {
	let text = '';
	try { text = await res.text(); } catch (e) { /* ignore */ }
	let code = null;
	let message = null;
	try {
		let j = JSON.parse(text);
		let e = j.error || {};
		code = e.code || (typeof e === 'string' ? e : null);
		message = e.message || null;
	} catch (e) { /* not JSON */ }
	return new GatewayError(res.status, code || `http_${res.status}`, message || `Gateway HTTP ${res.status}`);
}

/**
 * Parses an SSE byte stream into `data:` payloads. Handles events split across chunks and several
 * events in one chunk. Comments (": ping") and other fields are skipped.
 */
async function* sseData(stream) {
	let buf = '';
	for await (let chunk of stream) {
		buf += chunk.toString('utf8');
		let idx;
		while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
			let raw = buf.slice(0, idx);
			buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
			let data = raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
			if (data) yield data;
		}
	}
	let tail = buf.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
	if (tail) yield tail;
}

// Time limits for one answer. The first byte can take a while on a cold route (7.5 s seen on
// RapidRouter's first Llama call); after that, a silent stream is a stalled one.
// Mutable for tests.
const TIMEOUTS = { firstByteMs: 45000, idleMs: 30000, totalMs: 180000 };

/**
 * Streams one chat answer.
 * @param {object} model catalog entry
 * @param {Array} messages OpenAI-shape messages (already trimmed)
 * @param {{ userId: number, signal?: AbortSignal, onDelta: (text: string) => void, maxOutputTokens?: number, totalMs?: number }} opts
 *   maxOutputTokens and totalMs override the model's cap and the total time limit (documents)
 * @returns {Promise<{ text, usage: { promptTokens, completionTokens, costUsd } | null, provider, gatewayRequestId, gatewayModel, finishReason }>}
 * @throws GatewayError (HTTP or stream error; 504 gateway_timeout), NotConfiguredError, AbortError when opts.signal aborts
 */
async function streamChat(model, messages, opts) {
	if (!isConfigured(model)) throw new NotConfiguredError('AI gateway is not configured for ' + model.key);

	// Our own controller, so a timeout can stop the request, and so the connection is always
	// closed at the end: node-fetch keeps the socket open if the body isn't read to its end.
	let ctrl = new AbortController();
	let timedOut = null;
	let onOuterAbort = () => ctrl.abort();
	if (opts.signal) {
		if (opts.signal.aborted) ctrl.abort();
		else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
	}
	let idleTimer = null;
	let arm = (ms, why) => {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(() => { timedOut = why; ctrl.abort(); }, ms);
	};
	let totalTimer = setTimeout(() => { timedOut = 'total'; ctrl.abort(); }, opts.totalMs || TIMEOUTS.totalMs);
	arm(TIMEOUTS.firstByteMs, 'first_byte');

	let text = '';
	let asAbort = (err) => {
		if (timedOut) {
			let e = new GatewayError(504, 'gateway_timeout', `Gateway timed out (${timedOut})`);
			e.partialText = text;
			return e;
		}
		let e = new Error('aborted');
		e.name = 'AbortError';
		e.partialText = text;
		return e;
	};

	try {
		let res;
		try {
			res = await fetch(config.aiGatewayBaseUrl + '/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${keyFor(model)}`,
					'Content-Type': 'application/json',
					Accept: 'text/event-stream'
				},
				body: JSON.stringify(buildBody(model, messages, opts.userId, opts.maxOutputTokens)),
				signal: ctrl.signal
			});
		} catch (err) {
			if (err.name === 'AbortError') throw asAbort(err);
			// node-fetch messages carry the URL; keep only the kind of failure.
			throw new GatewayError(503, 'gateway_unreachable', `Gateway request failed: ${err.type || err.code || 'network error'}`);
		}

		// Aborting below makes node-fetch emit 'error' on the body; unheard, that would crash the process.
		if (res.body && res.body.on) res.body.on('error', () => {});
		if (!res.ok) throw await errorFromResponse(res);

		let gatewayRequestId = res.headers.get('x-request-id') || null;
		let usage = null;
		let provider = null;
		let finishReason = null;

		try {
			for await (let data of sseData(res.body)) {
				arm(TIMEOUTS.idleMs, 'idle');
				if (data === '[DONE]') break;
				let chunk;
				try { chunk = JSON.parse(data); } catch (e) { continue; }
				if (chunk.error) {
					let e = chunk.error;
					throw new GatewayError(502, e.code || 'stream_error', e.message || 'Gateway stream error');
				}
				if (chunk.provider) provider = chunk.provider;
				let choice = chunk.choices && chunk.choices[0];
				if (choice) {
					let piece = choice.delta && typeof choice.delta.content === 'string' ? choice.delta.content : '';
					if (piece) {
						text += piece;
						opts.onDelta(piece);
					}
					if (choice.finish_reason) finishReason = choice.finish_reason;
				}
				if (chunk.usage) {
					usage = {
						promptTokens: chunk.usage.prompt_tokens ?? null,
						completionTokens: chunk.usage.completion_tokens ?? null,
						costUsd: typeof chunk.usage.cost === 'number' ? chunk.usage.cost : null
					};
				}
			}
		} catch (err) {
			if (err.name === 'AbortError' || err.type === 'aborted') throw asAbort(err);
			if (err instanceof GatewayError) {
				err.partialText = text;
				throw err;
			}
			let e = new GatewayError(502, 'stream_broken', 'Gateway stream broke');
			e.partialText = text;
			throw e;
		}
		if (ctrl.signal.aborted) throw asAbort();

		return { text, usage, provider, gatewayRequestId, gatewayModel: model.ids[config.aiGateway], finishReason };
	} finally {
		clearTimeout(idleTimer);
		clearTimeout(totalTimer);
		if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
		ctrl.abort(); // closes the socket; a no-op once the response has ended
	}
}

/** GET /credits: the gateway account's balance in rupees (RapidRouter only). */
async function getBalanceInr() {
	let key = config.aiKeyChatFast || config.aiKeyChatSmart;
	if (!key) throw new NotConfiguredError('No AI gateway key');
	let res = await fetch(config.aiGatewayBaseUrl + '/credits', { headers: { Authorization: `Bearer ${key}` } });
	if (!res.ok) throw await errorFromResponse(res);
	let j = await res.json();
	let d = j.data || j;
	return typeof d.balance_inr === 'number' ? d.balance_inr : Number(d.balance_inr);
}

module.exports = { TIMEOUTS, streamChat, getBalanceInr, isConfigured, anonymousUser, sseData, buildBody, GatewayError, NotConfiguredError };
