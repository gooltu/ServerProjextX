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

function buildBody(model, messages, userId) {
	let body = {
		model: model.ids[config.aiGateway],
		messages,
		max_tokens: model.caps.maxOutputTokens,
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

/**
 * Streams one chat answer.
 * @param {object} model catalog entry
 * @param {Array} messages OpenAI-shape messages (already trimmed)
 * @param {{ userId: number, signal?: AbortSignal, onDelta: (text: string) => void }} opts
 * @returns {Promise<{ text, usage: { promptTokens, completionTokens, costUsd } | null, provider, gatewayRequestId, gatewayModel, finishReason }>}
 * @throws GatewayError (HTTP or stream error), NotConfiguredError, AbortError when aborted
 */
async function streamChat(model, messages, opts) {
	if (!isConfigured(model)) throw new NotConfiguredError('AI gateway is not configured for ' + model.key);

	let res;
	try {
		res = await fetch(config.aiGatewayBaseUrl + '/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${keyFor(model)}`,
				'Content-Type': 'application/json',
				Accept: 'text/event-stream'
			},
			body: JSON.stringify(buildBody(model, messages, opts.userId)),
			signal: opts.signal
		});
	} catch (err) {
		if (err.name === 'AbortError') throw err;
		// node-fetch messages carry the URL; keep only the kind of failure.
		throw new GatewayError(503, 'gateway_unreachable', `Gateway request failed: ${err.type || err.code || 'network error'}`);
	}

	if (!res.ok) throw await errorFromResponse(res);

	let gatewayRequestId = res.headers.get('x-request-id') || null;
	let text = '';
	let usage = null;
	let provider = null;
	let finishReason = null;

	try {
		for await (let data of sseData(res.body)) {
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
		if (err.name === 'AbortError' || err.type === 'aborted') {
			let e = new Error('aborted');
			e.name = 'AbortError';
			e.partialText = text;
			throw e;
		}
		if (err instanceof GatewayError) {
			err.partialText = text;
			throw err;
		}
		let e = new GatewayError(502, 'stream_broken', 'Gateway stream broke');
		e.partialText = text;
		throw e;
	}

	return { text, usage, provider, gatewayRequestId, gatewayModel: model.ids[config.aiGateway], finishReason };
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

module.exports = { streamChat, getBalanceInr, isConfigured, anonymousUser, sseData, buildBody, GatewayError, NotConfiguredError };
