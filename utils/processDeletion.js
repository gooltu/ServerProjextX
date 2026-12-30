'use strict';

let knex = require('../db/knex');
let deleteUser = require('./deleteUser');
let mongooseAdmin = require('./mongooseAdmin');
let aiDocuments = require('./aiDocuments');

/**
 * Executes one deletion_requests row: MongooseIM chat data first (aborts with nothing changed if
 * that fails), then the user's Jewel AI document files in S3 are emptied (aborts too), then every game-server row (utils/deleteUser.js), then marks the request done.
 *
 * @param {number} requestId
 * @param {{ adminId?: number }} [opts] when given, an adminlogs row is written
 * @returns {Promise<{ status: string, userId: number|null }>}
 */
module.exports = async function processDeletion(requestId, opts = {}) {

	const request = await knex('deletion_requests').where({ id: requestId }).first();
	if (!request) {
		const err = new Error('Deletion request not found');
		err.status = 404;
		throw err;
	}
	if (request.status !== 'pending') {
		const err = new Error(`Deletion request already ${request.status}`);
		err.status = 409;
		throw err;
	}

	const user = await knex('jcusers').where({ phone: request.phone }).first('id');

	if (user) {
		await mongooseAdmin.removeUser(user.id);
		await aiDocuments.blankUserDocuments(user.id);
	}

	await knex.transaction(async (trx) => {
		if (user) await deleteUser(user.id, trx);
		await trx('deletion_requests').where({ id: requestId })
			.update({ status: 'done', user_id: user ? user.id : null, processed_at: trx.fn.now() });
		// Any other pending requests for the same phone are satisfied by this one.
		await trx('deletion_requests').where({ phone: request.phone, status: 'pending' })
			.update({ status: 'done', user_id: user ? user.id : null, processed_at: trx.fn.now() });
		if (opts.adminId) {
			await trx('adminlogs').insert({
				admin_id: opts.adminId,
				action: 'account_deleted',
				target_user_id: null,
				payload: JSON.stringify({ requestId, deletedUserId: user ? user.id : null })
			});
		}
	});

	return { status: 'done', userId: user ? user.id : null };
};
