'use strict';

let knex = require('../db/knex');

// Every game-server table holding a user's data, keyed by user_id. Order matters only
// for readability - all of these are leaves (nothing references them).
const USER_ID_TABLES = [
	'scores',
	'jewels',
	'taskusers',
	'gifttaskusers',
	'factoryuser',
	'factorylogs',
	'wallet',
	'walletlog',
	'diamondlog',
	'coinlog',
	'pointlog',
	'allgifts',
	'futuretasks',
	'iap_purchases',
	'achievementusers',
	'invite'
];

/**
 * Hard-deletes a user and everything tied to them from the game-server database, in one
 * transaction. Chat-side data (MAM archive, roster, MUC Light membership, push subscriptions)
 * lives in MongooseIM's own database and is removed separately via utils/mongooseAdmin.js -
 * utils/processDeletion.js runs both, MongooseIM first.
 *
 * Deliberately not covered: message copies already delivered to other people's devices.
 *
 * @returns {Promise<boolean>} false if the user didn't exist
 */
module.exports = async function deleteUser(userId, trxArg) {

	const run = async (trx) => {
		const user = await trx('jcusers').where({ id: userId }).first('id', 'phone');
		if (!user) return false;

		for (const table of USER_ID_TABLES) {
			await trx(table).where({ user_id: userId }).del();
		}

		// Market listings this user sold or bought. A sold listing with the buyer nulled out
		// would read as an open listing again, so the whole row goes.
		await trx('market').where({ seller_user_id: userId }).orWhere({ buyer_user_id: userId }).del();

		// Phone-keyed references held on *other* users' rows.
		await trx('invite').where({ invitee: user.phone }).del();
		await trx('jcusers').where({ reference: user.phone }).update({ reference: null });

		// Bombs this user sent stay on the targets' task lists, without the sender.
		await trx('taskusers').where({ sent_by: userId }).update({ sent_by: null });

		// adminlogs.target_user_id is ON DELETE SET NULL (migration 20261125120000).
		await trx('jcusers').where({ id: userId }).del();
		return true;
	};

	return trxArg ? run(trxArg) : knex.transaction(run);
};

module.exports.USER_ID_TABLES = USER_ID_TABLES;
