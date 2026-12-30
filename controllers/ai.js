'use strict'

// Jewel AI endpoints (CLAUDE.md "Jewel AI", docs/jewel-ai-backend-plan.md §6). Mounted at /ai/
// by routes/ai.js. Prompts and answers pass through and are never stored or logged.

let config = require('../utils/config');
let aiCatalog = require('../utils/aiCatalog');
let aiCredits = require('../utils/aiCredits');
let aiGateway = require('../utils/aiGateway');
let { buildPrompt, buildDocumentPrompt, estimateTokens, ContextError, PURPOSES, HOLD_PURPOSES, DOCUMENT_PURPOSES } = require('../utils/aiContext');
let aiDocuments = require('../utils/aiDocuments');
let { renderDocument, tidySource } = require('../utils/aiDocumentRender');
let knex = require('../db/knex');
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
// A document can take a while: up to 8000 tokens at a slow provider's pace.
const DOCUMENT_TOTAL_MS = 6 * 60 * 1000;
// After a document header the chat reply is only a lead-in: its first paragraph, at most this
// long. Models tend to write the whole document there too, so the first call is stopped.
const MAX_DOC_REPLY_CHARS = 500;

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

// GET /ai/models. documents: what a document costs in answers, the chat reply included.
ai.getModels = function (req, res) {
	let documents = {
		kinds: aiCatalog.DOC_KINDS,
		answers: Object.fromEntries(Object.entries(aiCatalog.DOC_SIZES).map(([k, v]) => [k, v.units + 1]))
	};
	return res.json({ error: false, models: aiCatalog.publicList(), documents });
};

// POST /ai/documents/url { prefix, file: 'page' | 'source' } - a 5-minute download URL for a
// document's file. Like chat media, anyone signed in who holds the prefix may read it.
ai.documentUrl = async function (req, res, next) {
	let { prefix, file } = req.body || {};
	try {
		let url = await aiDocuments.downloadUrl(prefix, file === undefined ? 'page' : file);
		if (!url) return sendError(res, 400, 'bad_input', 'Invalid document');
		return res.json({ error: false, url });
	} catch (err) {
		return next(err);
	}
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

// POST /ai/holds { requestId, model, purpose: 'group_ask' | 'direct_ask' } - takes 1 answer now for an ask shared in a group or 1:1 chat.
ai.createHold = async function (req, res, next) {
	let { requestId, purpose } = req.body || {};
	let choice = parseChoice(req.body && req.body.model);
	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return sendError(res, 400, 'bad_input', 'Invalid requestId');
	if (!HOLD_PURPOSES.includes(purpose)) return sendError(res, 400, 'bad_purpose', 'Holds are only for asks shared in a chat');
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
 * A thread or private ask may become a document (utils/aiDocuments.js): the model starts with a
 * header line, which is not sent as text. Then, between the chat text and done:
 *   document          { kind, title, outline, size }      (as soon as the header is read)
 *   document_start    { docId, prefix, size, units }       (its extra answers are taken)
 *   document_skipped  { reason: 'balance', needed }         (not enough answers; the chat text stands)
 *   document_progress { section, of }
 *   document_done     { docId, prefix, status, size, units, sections, charts }   (status done | partial;
 *                     a long document that fits the short cap is charged as short)
 *   document_failed   { code, refunded }                    (its extra answers are given back)
 * Errors found before streaming starts are ordinary JSON responses.
 */
ai.chat = async function (req, res, next) {
	let body = req.body || {};
	let { requestId, purpose, holdId } = body;
	let choice = parseChoice(body.model);

	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return sendError(res, 400, 'bad_input', 'Invalid requestId');
	if (!PURPOSES.includes(purpose)) return sendError(res, 400, 'bad_purpose', 'Unknown purpose');
	if (holdId !== undefined && (!HOLD_PURPOSES.includes(purpose) || typeof holdId !== 'string' || !UUID.test(holdId)))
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

	let sniffer = model.documents && DOCUMENT_PURPOSES.includes(purpose) ? new aiDocuments.HeaderSniffer() : null;
	let partial = '';
	let chatText = '';
	let say = (t) => {
		if (!t) return;
		chatText += t;
		send('delta', { t });
	};
	// The first call has its own controller, so a document's lead-in can be cut short.
	let firstCall = new AbortController();
	let onAbort = () => firstCall.abort();
	controller.signal.addEventListener('abort', onAbort, { once: true });
	let leadIn = '';
	let leadInDone = false;
	let endLeadIn = (text) => {
		leadInDone = true;
		say(text.trim());
		firstCall.abort();
	};
	let take = (text) => {
		if (!sniffer || !sniffer.header) return say(text);
		if (leadInDone || !text) return;
		leadIn += text;
		let lead = leadIn.replace(/^\s+/, '');
		let para = lead.search(/\n\s*\n/);
		if (para > 0) endLeadIn(lead.slice(0, para));
		else if (lead.length > MAX_DOC_REPLY_CHARS) endLeadIn(cutAtSentence(lead, MAX_DOC_REPLY_CHARS));
	};
	try {
		let out;
		try {
			out = await aiGateway.streamChat(model, prompt.messages, {
				userId: req.user.id,
				signal: firstCall.signal,
				onDelta: (t) => {
					if (firstTokenAt === null) firstTokenAt = Date.now();
					partial += t;
					let wasDecided = sniffer && sniffer.decided;
					let text = sniffer ? sniffer.feed(t) : t;
					if (sniffer && !wasDecided && sniffer.header) send('document', sniffer.header);
					take(text);
				}
			});
		} catch (err) {
			if (!(leadInDone && err.name === 'AbortError' && !controller.signal.aborted)) {
				finished = true;
				await failFirstAnswer(err, { req, reserved, model, prompt, partial, started, send });
				return;
			}
			// We stopped it after the lead-in: what was streamed is the whole first answer.
			out = { text: partial, usage: null, provider: null, gatewayRequestId: null, gatewayModel: model.ids[config.aiGateway], finishReason: 'stopped' };
		} finally {
			controller.signal.removeEventListener('abort', onAbort);
		}
		if (sniffer) {
			let wasDecided = sniffer.decided;
			let text = sniffer.end();
			if (!wasDecided && sniffer.header) send('document', sniffer.header);
			take(text);
			if (sniffer.header && !leadInDone) endLeadIn(cutAtSentence(leadIn.replace(/^\s+/, ''), MAX_DOC_REPLY_CHARS));
		}

		let first = usageOf(model, prompt.estimatedTokens, out);
		let header = sniffer && sniffer.header;
		if (header) {
			if (!chatText.trim()) say(`Here's your document: **${header.title}**`);
			let doc = await writeDocument({ req, reserved, model, prompt, header, chatText, send, signal: controller.signal });
			if (doc) {
				first.promptTokens += doc.promptTokens;
				first.completionTokens += doc.completionTokens;
				first.costUsd += doc.costUsd;
				first.costEstimated = first.costEstimated || doc.costEstimated;
			}
		}
		finished = true;

		await aiCredits.settle(reserved.requestId, {
			gateway: config.aiGateway, gatewayModel: out.gatewayModel, provider: out.provider,
			gatewayRequestId: out.gatewayRequestId, promptTokens: first.promptTokens, completionTokens: first.completionTokens,
			costUsd: first.costUsd, costEstimated: first.costEstimated,
			latencyMs: Date.now() - started, firstTokenMs: firstTokenAt ? firstTokenAt - started : null
		});
		let spent = (await knex('ai_requests').where({ id: reserved.requestId }).first('units')).units;
		send('done', { model: model.key, spent, balance: (await aiCredits.balances(req.user.id)).models });
	} finally {
		finished = true;
		inflight--;
		clearInterval(heartbeat);
		if (!res.writableEnded) res.end();
	}
};

// The text up to its last sentence end within max characters (or the first max characters).
function cutAtSentence(text, max) {
	if (text.length <= max) return text;
	let cut = text.slice(0, max);
	let end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('।'), cut.lastIndexOf('\n'));
	return end > max / 3 ? cut.slice(0, end + 1) : cut.trimEnd() + '…';
}

function usageOf(model, estimatedPromptTokens, out) {
	let completionTokens = out.usage && out.usage.completionTokens != null ? out.usage.completionTokens : estimateTokens(out.text);
	let promptTokens = out.usage && out.usage.promptTokens != null ? out.usage.promptTokens : estimatedPromptTokens;
	let costEstimated = !(out.usage && out.usage.costUsd != null);
	let costUsd = costEstimated ? estimateCost(model, promptTokens, completionTokens) : out.usage.costUsd;
	return { promptTokens, completionTokens, costUsd, costEstimated };
}

// The first (chat) answer failed or was cancelled: refund or settle, as before documents.
async function failFirstAnswer(err, { reserved, model, prompt, partial, started, send }) {
	let streamedTokens = estimateTokens(partial);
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
		return;
	}
	let code = gatewayErrorCode(err, model);
	console.error(`Jewel AI: answer failed on ${model.key}: ${errSummary(err)}`);
	await aiCredits.release(reserved.requestId, 'failed', { ...info, errorCode: String(err.code || 'error').slice(0, 48) });
	send('error', { code, refunded: true });
}

function gatewayErrorCode(err, model) {
	if (err instanceof aiGateway.GatewayError) {
		if (err.status === 402) {
			trippedUntil[model.tier] = Date.now() + TRIP_MS;
			console.error(`Jewel AI: gateway refused for lack of balance or a key cap (${err.code}); ${model.tier} tier paused`);
			return 'resting';
		}
		if (err.status === 429) return 'busy';
	}
	return 'model_unavailable';
}

/**
 * Writes the document the first answer asked for: takes its extra answers (falling back to a
 * shorter size, or none, when the balance is short), streams it from the model, renders it and
 * stores it in S3. Never throws; failures are sent as events and the extra answers go back.
 * @returns {Promise<{ promptTokens, completionTokens, costUsd, costEstimated }|null>} the
 *   document call's usage when the model was called and its answers kept, else null
 */
async function writeDocument({ req, reserved, model, prompt, header, chatText, send, signal }) {
	let sizes = header.size === 'long' ? ['long', 'short'] : ['short'];
	let size = null, taken = null;
	try {
		for (let s of sizes) {
			taken = await aiCredits.extend(reserved.requestId, aiCatalog.DOC_SIZES[s].units);
			if (taken) { size = s; break; }
		}
	} catch (err) {
		console.error(`Jewel AI: document reserve failed: ${errSummary(err)}`);
		send('document_failed', { code: 'error', refunded: true });
		return null;
	}
	if (!taken) {
		send('document_skipped', { reason: 'balance', needed: aiCatalog.DOC_SIZES[sizes[sizes.length - 1]].units });
		return null;
	}

	let units = taken.reduce((n, t) => n + t.units, 0);
	let docId = aiDocuments.newDocId();
	let prefix = aiDocuments.prefixFor(req.user.id, docId);
	try {
		await knex('ai_documents').insert({
			id: docId, user_id: req.user.id, request_id: reserved.requestId, kind: header.kind, size,
			title: header.title, s3_prefix: prefix, units, status: 'writing'
		});
	} catch (err) {
		console.error(`Jewel AI: document row failed: ${errSummary(err)}`);
		await giveBack(reserved.requestId, taken, docId);
		send('document_failed', { code: 'error', refunded: true });
		return null;
	}
	send('document_start', { docId, prefix, size, units });

	let messages = buildDocumentPrompt(prompt, header, chatText);
	let source = '';
	let sections = 0;
	let of = header.outline.length || null;
	let outcome = 'done';
	let out = null;
	try {
		out = await aiGateway.streamChat(model, messages, {
			userId: req.user.id,
			signal,
			maxOutputTokens: aiCatalog.DOC_SIZES[size].maxOutputTokens,
			totalMs: DOCUMENT_TOTAL_MS,
			onDelta: (t) => {
				source += t;
				let n = (source.match(/^## /gm) || []).length;
				if (n > sections) {
					sections = n;
					send('document_progress', { section: of ? Math.min(n, of) : n, of });
				}
			}
		});
		if (out.finishReason === 'length') outcome = 'partial';
	} catch (err) {
		source = err.partialText || source;
		if (err.name !== 'AbortError' || estimateTokens(source) < CANCEL_REFUND_TOKENS) {
			if (err.name !== 'AbortError') console.error(`Jewel AI: document failed on ${model.key}: ${errSummary(err)}`);
			await giveBack(reserved.requestId, taken, docId);
			send('document_failed', { code: err.name === 'AbortError' ? 'cancelled' : gatewayErrorCode(err, model), refunded: true });
			return null;
		}
		outcome = 'partial'; // cancelled after real work: keep what was written
	}

	source = tidySource(source);
	let codeHeavy = aiDocuments.codeShare(source) > aiDocuments.MAX_CODE_SHARE;
	if (codeHeavy) outcome = 'partial';
	let rendered;
	try {
		rendered = renderDocument({
			title: header.title, kind: header.kind, model: model.name, createdAt: new Date(), source,
			partial: outcome === 'partial' && !codeHeavy, codeHeavy
		});
		await aiDocuments.upload(prefix, { html: rendered.html, source });
	} catch (err) {
		console.error(`Jewel AI: document store failed: ${errSummary(err)}`);
		await giveBack(reserved.requestId, taken, docId);
		send('document_failed', { code: 'store_failed', refunded: true });
		return null;
	}

	// The model chose the size, but a "long" document that fits the short cap is charged as short.
	let written = out && out.usage && out.usage.completionTokens != null ? out.usage.completionTokens : estimateTokens(source);
	let update = { status: outcome, finished_at: knex.fn.now() };
	if (size !== 'short' && written <= aiCatalog.DOC_SIZES.short.maxOutputTokens) {
		let back = units - aiCatalog.DOC_SIZES.short.units;
		try {
			await aiCredits.unextend(reserved.requestId, takeBack(taken, back));
			size = 'short';
			units -= back;
			Object.assign(update, { size, units });
		} catch (err) {
			console.error(`Jewel AI: document size refund failed: ${errSummary(err)}`);
		}
	}
	try {
		await knex('ai_documents').where({ id: docId }).update(update);
	} catch (err) {
		console.error(`Jewel AI: document status failed: ${errSummary(err)}`); // the page is stored; the status is only a record
	}
	send('document_done', { docId, prefix, status: outcome, size, units, sections: rendered.sections, charts: rendered.charts });
	if (out) return usageOf(model, estimateTokens(messages.map(m => m.content).join('\n')), out);
	let completionTokens = estimateTokens(source);
	let promptTokens = estimateTokens(messages.map(m => m.content).join('\n'));
	return { promptTokens, completionTokens, costUsd: estimateCost(model, promptTokens, completionTokens), costEstimated: true };
}

// `units` of what extend() took, newest lots first (those expire last).
function takeBack(taken, units) {
	let out = [];
	for (let i = taken.length - 1; i >= 0 && units > 0; i--) {
		let n = Math.min(units, taken[i].units);
		out.push({ lotId: taken[i].lotId, units: n });
		units -= n;
	}
	return out;
}

async function giveBack(requestId, taken, docId) {
	try {
		await aiCredits.unextend(requestId, taken);
		await knex('ai_documents').where({ id: docId }).update({ status: 'failed', finished_at: knex.fn.now() });
	} catch (err) {
		console.error(`Jewel AI: document refund failed: ${errSummary(err)}`);
	}
}

function estimateCost(model, promptTokens, completionTokens) {
	return (promptTokens * model.expectedUsd.in + completionTokens * model.expectedUsd.out) / 1e6;
}

// For tests.
ai._reset = function () {
	inflight = 0;
	trippedUntil = { fast: 0, smart: 0 };
};
