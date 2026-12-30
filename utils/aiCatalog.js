'use strict';

// Jewel AI model catalog (docs/jewel-ai-backend-plan.md §2). The key is what the app, gifts and
// credit lots use. The gateway ids behind it may change without touching anyone's balance;
// changing what a key *means* (a different class of model) gets a new key instead.
//
// tier: fast = open weights (Auto may spend it), smart = closed (only when the user picks it).
// unit: answer | image | video | second (audio, shown as minutes).
// caps: per-request limits that bound the worst-case cost of one unit.
// priceGuard: USD per 1M tokens, sent as provider.max_price so a dearer route is never used.
// expectedUsd: list price per 1M tokens, used to estimate a cancelled stream's cost.

let config = require('./config');

const CHAT_CAPS = Object.freeze({ maxInputTokens: 4000, maxOutputTokens: 1000 });

// Long answers written as a document (utils/aiDocuments.js). The model picks the size; the size
// sets both the extra answers taken and the output cap, so a cheaper size only buys a shorter
// document. units is on top of the 1 answer the chat reply already took.
const DOC_SIZES = Object.freeze({
	short: Object.freeze({ maxOutputTokens: 3000, units: 1 }),
	long: Object.freeze({ maxOutputTokens: 8000, units: 3 })
});
// No code documents: Jewel AI answers coding questions inline, briefly (utils/aiContext.js).
const DOC_KINDS = Object.freeze(['report', 'study', 'letter', 'data', 'guide']);

const MODELS = Object.freeze({
	llama: Object.freeze({
		key: 'llama', name: 'Llama', maker: 'Meta', kind: 'chat', tier: 'fast', unit: 'answer',
		ids: Object.freeze({ rapidrouter: 'meta-llama/llama-3.3-70b-instruct', openrouter: 'meta-llama/llama-3.3-70b-instruct' }),
		caps: CHAT_CAPS,
		documents: true,
		priceGuard: Object.freeze({ prompt: 0.15, completion: 0.5 }),
		expectedUsd: Object.freeze({ in: 0.10, out: 0.32 }),
		enabled: true
	}),
	deepseek: Object.freeze({
		key: 'deepseek', name: 'DeepSeek', maker: 'DeepSeek', kind: 'chat', tier: 'fast', unit: 'answer',
		ids: Object.freeze({ rapidrouter: 'deepseek/deepseek-v4-flash', openrouter: 'deepseek/deepseek-v4-flash' }),
		caps: CHAT_CAPS,
		documents: true,
		priceGuard: Object.freeze({ prompt: 0.15, completion: 0.3 }),
		expectedUsd: Object.freeze({ in: 0.09, out: 0.18 }),
		enabled: true
	})
});

function getModel(key) {
	return typeof key === 'string' && Object.prototype.hasOwnProperty.call(MODELS, key) ? MODELS[key] : null;
}

function disabledKeys() {
	return new Set(String(config.aiDisabledModels || '').split(',').map(s => s.trim()).filter(Boolean));
}

// Enabled in code and not switched off by AI_DISABLED_MODELS.
function isAvailable(key) {
	let m = getModel(key);
	return Boolean(m && m.enabled && !disabledKeys().has(key));
}

// What the app may see: no gateway ids, no prices.
function publicList() {
	return Object.values(MODELS).map(m => ({
		key: m.key, name: m.name, maker: m.maker, kind: m.kind, tier: m.tier, unit: m.unit,
		available: isAvailable(m.key), documents: Boolean(m.documents)
	}));
}

module.exports = { MODELS, DOC_SIZES, DOC_KINDS, getModel, isAvailable, publicList };
