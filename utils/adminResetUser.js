'use strict';

let crypto = require('crypto');
let knex = require('../db/knex');
let mongooseAdmin = require('./mongooseAdmin');
let { USER_ID_TABLES } = require('./deleteUser');
let aiDocuments = require('./aiDocuments');
let { seedInitialGame, STARTING_JEWELS } = require('./initializeGame');

// Admin "full reset": puts an existing account back where a newly verified player starts, in
// both databases, while keeping the account itself (id, phone, JID). See CLAUDE.md.

// Team JewelChat is the admin console's own chat account (controllers/admin.js getChatCredential).
const PROTECTED_USER_IDS = [1];

// What registration writes for a new jcusers row (controllers/registration.js registerPhoneNumber),
// plus every profile field initialDetails/updateProfile can fill in later, cleared.
const INITIAL_PROFILE = {
	name: 'defaultJCUname',
	status: 'Keep collecting...',
	reference: null,
	gender: null,
	dob: null,
	address: null,
	upi: null,
	push_service: null,
	device_id: null
};

// Never select vcode/scode (OTP/refresh secrets) or device tokens.
const PROFILE_COLUMNS = ['id', 'phone', 'name', 'status', 'reference', 'gender', 'dob', 'address', 'upi',
	'active', 'initialized', 'created_at', 'updated_at'];

function httpError(status, message) {
	let err = new Error(message);
	err.status = status;
	return err;
}

async function gameSnapshot(userId, db = knex) {
	let counts = {};
	for (let table of USER_ID_TABLES) {
		let row = await db(table).where({ user_id: userId }).count({ n: '*' }).first();
		counts[table] = Number(row.n);
	}
	let sold = await db('market').where({ seller_user_id: userId }).count({ n: '*' }).first();
	let bought = await db('market').where({ buyer_user_id: userId }).count({ n: '*' }).first();
	counts.market_seller = Number(sold.n);
	counts.market_buyer = Number(bought.n);

	let [scores, wallet, jewels] = await Promise.all([
		db('scores').where({ user_id: userId }).first('level', 'points', 'total_points', 'max_level_points', 'storesize'),
		db('wallet').where({ user_id: userId }).first('money'),
		db('jewels').where({ 'jewels.user_id': userId }).where('jewels.count', '>', 0)
			.join('jeweltype', 'jewels.jeweltype_id', '=', 'jeweltype.id')
			.orderBy('jewels.jeweltype_id')
			.select('jewels.jeweltype_id', 'jeweltype.name', 'jewels.count', 'jewels.total_count')
	]);
	return { counts, scores: scores || null, wallet: wallet ? { money: Number(wallet.money) } : null, jewels };
}

async function initialState() {
	let ids = Object.keys(STARTING_JEWELS).map(Number);
	let names = await knex('jeweltype').whereIn('id', ids).select('id', 'name');
	let nameById = new Map(names.map((r) => [r.id, r.name]));
	return {
		profile: { name: INITIAL_PROFILE.name, status: INITIAL_PROFILE.status },
		scores: { level: 1, points: 5, total_points: 5 },
		wallet: { money: 0 },
		jewels: ids.map((id) => ({ jeweltype_id: id, name: nameById.get(id) || String(id), count: STARTING_JEWELS[id] }))
	};
}

/**
 * Everything a reset would wipe, plus the state it resets to. The chat part comes from
 * MongooseIM and is `{ error }` if that's unreachable.
 */
async function previewReset(userId) {
	let profile = await knex('jcusers').where({ id: userId }).first(PROFILE_COLUMNS);
	if (!profile)
		throw httpError(404, 'User not found');

	let [game, chat, initial] = await Promise.all([
		gameSnapshot(userId),
		mongooseAdmin.getUserOverview(userId).catch((e) => ({ error: e.message })),
		initialState()
	]);
	return { profile, game, chat, initial, protected: PROTECTED_USER_IDS.includes(userId) };
}

/**
 * Order: MongooseIM first (any error aborts with nothing changed, same as account deletion),
 * then the game database in one transaction, then the user's live chat sessions are kicked so
 * the app reconnects into the empty state.
 *
 * @param {{ adminId: number, signOut?: boolean }} opts signOut rotates scode, which invalidates
 *   the app's refresh token and chat password, so the player has to log in again with an OTP.
 */
async function resetUser(userId, opts) {
	if (PROTECTED_USER_IDS.includes(userId))
		throw httpError(403, 'This account cannot be reset');

	let profile = await knex('jcusers').where({ id: userId }).first(PROFILE_COLUMNS);
	if (!profile)
		throw httpError(404, 'User not found');
	let before = await gameSnapshot(userId);

	// MongooseIM's remove_user hook clears MAM, roster, MUC Light membership, vCard and push
	// subscriptions. The account survives it: auth is HTTP-backed (controllers/mongooseim.js),
	// so the JID keeps working for as long as the jcusers row exists.
	try {
		await mongooseAdmin.removeUser(userId);
	} catch (e) {
		throw httpError(502, `Chat server: ${e.message}. Nothing was changed.`);
	}
	// Jewel AI document pages in S3 (utils/aiDocuments.js), before their rows go.
	try {
		await aiDocuments.blankUserDocuments(userId);
	} catch (e) {
		throw httpError(502, `File storage: ${e.message}. Chat data was cleared; nothing else was changed.`);
	}

	let signOut = Boolean(opts.signOut);
	await knex.transaction(async (trx) => {
		await trx('jcusers').where({ id: userId }).forUpdate().first('id');

		for (let table of USER_ID_TABLES)
			await trx(table).where({ user_id: userId }).del();
		// As in deleteUser: a sold listing with one side gone would read as open again.
		await trx('market').where({ seller_user_id: userId }).orWhere({ buyer_user_id: userId }).del();

		await seedInitialGame(trx, userId);

		let update = { ...INITIAL_PROFILE, updated_at: trx.fn.now() };
		if (signOut) {
			update.scode = crypto.randomBytes(16).toString('hex');
			update.vcode = null;
		}
		await trx('jcusers').where({ id: userId }).update(update);

		await trx('adminlogs').insert({
			admin_id: opts.adminId,
			action: 'user_reset',
			target_user_id: userId,
			payload: JSON.stringify({ signOut, before: { profile, ...before } })
		});
	});

	// Best effort: the reset itself is done by now.
	let kicked = 0, kickError = null;
	try {
		kicked = await mongooseAdmin.kickUser(userId, 'Account reset');
	} catch (e) {
		kickError = e.message;
	}

	return { userId, signedOut: signOut, sessionsKicked: kicked, kickError };
}

module.exports = { previewReset, resetUser, PROTECTED_USER_IDS, INITIAL_PROFILE };
