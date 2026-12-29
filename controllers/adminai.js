'use strict'

// Admin console: a player's Jewel AI balances, and support grants (routes/admin.js).

let knex = require('../db/knex');
let aiCredits = require('../utils/aiCredits');
let aiCatalog = require('../utils/aiCatalog');
let config = require('../utils/config');

let adminai = module.exports;

const MAX_ADMIN_UNITS = 10000;
const MAX_NOTE = 500;

function parseUserId(req) {
	let id = Number(req.params.id);
	return Number.isInteger(id) && id > 0 ? id : null;
}

async function findUser(req, res) {
	let userId = parseUserId(req);
	if (!userId) {
		res.status(400).json({ error: true, message: 'Invalid user id' });
		return null;
	}
	let user = await knex('jcusers').where({ id: userId }).first('id');
	if (!user) {
		res.status(404).json({ error: true, message: 'User not found' });
		return null;
	}
	return user;
}

// GET /admin/users/:id/aiCredits
adminai.getUserAiCredits = async function (req, res, next) {
	try {
		let user = await findUser(req, res);
		if (!user) return;
		let [b, h] = await Promise.all([aiCredits.balances(user.id), aiCredits.history(user.id, { limit: 50 })]);
		return res.json({ error: false, ...b, history: h.entries, catalog: aiCatalog.publicList() });
	} catch (err) {
		return next(err);
	}
};

// POST /admin/users/:id/aiCredits { modelKey, units, validDays, note? }
adminai.grantAiCredits = async function (req, res, next) {
	let { modelKey, units, validDays, note } = req.body || {};
	if (!aiCatalog.getModel(modelKey)) return res.status(400).json({ error: true, message: 'Unknown modelKey' });
	if (!Number.isInteger(units) || units < 1 || units > MAX_ADMIN_UNITS)
		return res.status(400).json({ error: true, message: `units must be an integer from 1 to ${MAX_ADMIN_UNITS}` });
	if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365)
		return res.status(400).json({ error: true, message: 'validDays must be an integer from 1 to 365' });
	if (note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE))
		return res.status(400).json({ error: true, message: `note must be a string of at most ${MAX_NOTE} characters` });

	try {
		let user = await findUser(req, res);
		if (!user) return;
		let lot = await knex.transaction(async trx => {
			let [logId] = await trx('adminlogs').insert({
				admin_id: req.user.id,
				action: 'ai_credits_grant',
				target_user_id: user.id,
				payload: JSON.stringify({ modelKey, units, validDays, note: note || null })
			});
			return aiCredits.grant(trx, user.id, { modelKey, units, validDays, source: 'admin', sourceRef: `adminlogs:${logId}` });
		});
		return res.json({ error: false, lotId: lot.lotId, ...(await aiCredits.balances(user.id)) });
	} catch (err) {
		if (err instanceof aiCredits.AiError) return res.status(err.status).json({ error: true, message: err.message });
		return next(err);
	}
};

// GET /admin/aiModels: the model picker for AI gifts. `modality` is what an AI gift's reward
// must say for the model (chat models are text); `available` is false while a model is off,
// and every AI gift shows "Coming soon" while Jewel AI itself is off (`aiEnabled`).
const MODALITY_BY_KIND = { chat: 'text', image: 'image', video: 'video', audio: 'audio' };

adminai.getAiModels = async function (req, res, next) {
	try {
		let models = aiCatalog.publicList().map(m => ({ ...m, modality: MODALITY_BY_KIND[m.kind] || 'text' }));
		return res.json({ error: false, aiEnabled: Boolean(config.aiEnabled), models });
	} catch (err) {
		return next(err);
	}
};
