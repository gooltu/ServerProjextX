'use strict';

// Gift kinds and their reward shapes (CLAUDE.md "Game tab gifts"). Used by the admin to validate
// a gift and by controllers/gifts.js to describe one to the app.

let config = require('./config');
let { getModel, isAvailable } = require('./aiCatalog');

const NEW_KINDS = ['currency', 'story_card', 'ai_credit'];
const KINDS = ['physical', ...NEW_KINDS];

const RARITIES = ['common', 'rare', 'epic', 'legendary'];
const MODALITIES = ['text', 'image', 'video', 'audio'];
const LICENSES = ['open', 'closed'];
// The unit an AI amount is counted in follows its modality: text models give answers, image
// models images, video models videos, audio models minutes. Never "credits" or "replies".
const UNIT_BY_MODALITY = { text: 'answers', image: 'images', video: 'videos', audio: 'minutes' };

// Currency packs credit the jewels table: diamonds are jeweltype 0, coins jeweltype 1.
const JEWELTYPE_BY_CURRENCY = { diamond: 0, coin: 1 };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_AMOUNT = 1000000;

function isIntIn(v, min, max) {
	return Number.isInteger(v) && v >= min && v <= max;
}

function text(v, max, field, required) {
	if (v === undefined || v === null || v === '') {
		if (required) return { message: `reward.${field} is required` };
		return { value: undefined };
	}
	if (typeof v !== 'string' || v.trim().length === 0 || v.length > max)
		return { message: `reward.${field} must be a string of at most ${max} characters` };
	return { value: v.trim() };
}

function httpsUrl(v, field) {
	if (v === undefined || v === null || v === '')
		return { value: undefined };
	let url = null;
	try { url = new URL(v); } catch (e) { /* invalid */ }
	if (typeof v !== 'string' || !url || url.protocol !== 'https:' || v.length > 255)
		return { message: `reward.${field} must be an https URL (at most 255 characters)` };
	return { value: v };
}

// Collects fields from `spec` ({ key: result }); the first result with a message wins.
function build(spec) {
	let out = {};
	for (let [key, r] of Object.entries(spec)) {
		if (r.message) return { message: r.message };
		if (r.value !== undefined) out[key] = r.value;
	}
	return { reward: out };
}

function oneOf(v, list, field) {
	return list.includes(v) ? { value: v } : { message: `reward.${field} must be one of ${list.join(', ')}` };
}

function int(v, min, max, field) {
	return isIntIn(v, min, max) ? { value: v } : { message: `reward.${field} must be an integer from ${min} to ${max}` };
}

function id(v, field) {
	return typeof v === 'string' && ID_RE.test(v) ? { value: v } : { message: `reward.${field} must be 1-64 letters, digits, _ or -` };
}

/**
 * Validates a new-kind gift's reward. Returns { reward } (a clean copy) or { message }.
 */
function normalizeReward(kind, r) {
	if (!r || typeof r !== 'object' || Array.isArray(r))
		return { message: 'reward must be an object' };

	if (kind === 'currency') {
		return build({
			currency: oneOf(r.currency, Object.keys(JEWELTYPE_BY_CURRENCY), 'currency'),
			amount: int(r.amount, 1, MAX_AMOUNT, 'amount')
		});
	}

	if (kind === 'story_card') {
		return build({
			cardId: id(r.cardId, 'cardId'),
			name: text(r.name, 64, 'name', true),
			nameDevanagari: text(r.nameDevanagari, 64, 'nameDevanagari', false),
			setId: id(r.setId, 'setId'),
			setName: text(r.setName, 64, 'setName', true),
			setSize: int(r.setSize, 1, 100, 'setSize'),
			rarity: oneOf(r.rarity, RARITIES, 'rarity'),
			artUrl: httpsUrl(r.artUrl, 'artUrl')
		});
	}

	if (kind === 'ai_credit') {
		let modality = oneOf(r.modality, MODALITIES, 'modality');
		if (modality.message) return modality;
		let unit = r.unit === undefined ? UNIT_BY_MODALITY[r.modality] : r.unit;
		if (unit !== UNIT_BY_MODALITY[r.modality])
			return { message: `reward.unit for a ${r.modality} model must be ${UNIT_BY_MODALITY[r.modality]}` };
		let tags = r.tags === undefined ? [] : r.tags;
		if (!Array.isArray(tags) || tags.length > 6 || tags.some(t => typeof t !== 'string' || !t.trim() || t.length > 24))
			return { message: 'reward.tags must be at most 6 strings of at most 24 characters' };
		let model = getModel(r.modelId);
		if (!model)
			return { message: 'reward.modelId must be a model key from utils/aiCatalog.js' };
		if (model.kind === 'chat' && r.modality !== 'text')
			return { message: `reward.modality must be text for ${r.modelId}` };
		return build({
			modelId: id(r.modelId, 'modelId'),
			name: text(r.name, 64, 'name', true),
			maker: text(r.maker, 64, 'maker', true),
			modality,
			license: oneOf(r.license, LICENSES, 'license'),
			amount: int(r.amount, 1, MAX_AMOUNT, 'amount'),
			unit: { value: unit },
			unitDetail: text(r.unitDetail, 64, 'unitDetail', false),
			logoUrl: httpsUrl(r.logoUrl, 'logoUrl'),
			monogram: text(r.monogram, 3, 'monogram', true),
			validDays: int(r.validDays, 1, 3650, 'validDays'),
			tags: { value: tags.map(t => t.trim()) }
		});
	}

	return { message: `kind must be one of ${KINDS.join(', ')}` };
}

/**
 * Optional "Want more?" offer shown on a gift's details page: a one-time Play product.
 * The app shows nothing for it yet (phase 3); stored so the admin can prepare it.
 */
function normalizeMoreOffer(o) {
	if (o === undefined || o === null)
		return { value: null };
	if (typeof o !== 'object' || Array.isArray(o))
		return { message: 'more_offer must be an object or null' };
	if (typeof o.productId !== 'string' || !ID_RE.test(o.productId))
		return { message: 'more_offer.productId must be 1-64 letters, digits, _ or -' };
	if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 64)
		return { message: 'more_offer.name must be a string of at most 64 characters' };
	let perks = o.perks === undefined ? [] : o.perks;
	if (!Array.isArray(perks) || perks.length > 6 || perks.some(p => typeof p !== 'string' || !p.trim() || p.length > 80))
		return { message: 'more_offer.perks must be at most 6 strings of at most 80 characters' };
	return { value: { productId: o.productId, name: o.name.trim(), perks: perks.map(p => p.trim()) } };
}

// Whether a gift can be won today. An AI gift needs Jewel AI on (AI_ENABLED) and its model
// enabled in utils/aiCatalog.js; otherwise the app shows it as "Coming soon", and switching the
// model on needs no app release.
function isGiftAvailable(kind, reward) {
	if (kind === 'currency' || kind === 'story_card')
		return true;
	if (kind === 'ai_credit')
		return Boolean(config.aiEnabled && reward && isAvailable(reward.modelId));
	return false;
}

// AI lots count audio in seconds; the gift says minutes.
function aiGrantUnits(reward) {
	return reward.unit === 'minutes' ? reward.amount * 60 : reward.amount;
}

function parseJson(v) {
	if (v === null || v === undefined) return null;
	if (typeof v === 'string') {
		try { return JSON.parse(v); } catch (e) { return null; }
	}
	return v;
}

module.exports = {
	KINDS,
	NEW_KINDS,
	RARITIES,
	MODALITIES,
	UNIT_BY_MODALITY,
	JEWELTYPE_BY_CURRENCY,
	normalizeReward,
	normalizeMoreOffer,
	isGiftAvailable,
	aiGrantUnits,
	parseJson
};
