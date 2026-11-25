#!/usr/bin/env node
'use strict';

// Processes account-deletion requests from the CLI.
//   node scripts/process-deletion.js            -> list pending requests
//   node scripts/process-deletion.js <id>       -> delete that request's account
// Uses the same env/.env as the app (knexfile by NODE_ENV, MIM_ADMIN_* for MongooseIM).

const knex = require('../db/knex');
const processDeletion = require('../utils/processDeletion');

async function main() {
	const id = process.argv[2];
	if (!id) {
		const rows = await knex('deletion_requests').where({ status: 'pending' }).orderBy('created_at');
		if (rows.length === 0) console.log('No pending deletion requests.');
		for (const r of rows) console.log(`#${r.id}  phone=${r.phone}  created=${r.created_at}  reason=${r.reason || ''}`);
		return;
	}
	const result = await processDeletion(Number(id));
	console.log(`Request #${id}: ${result.status}${result.userId ? ` (user ${result.userId} deleted)` : ' (no matching account)'}`);
}

main()
	.catch((err) => { console.error(err.message); process.exitCode = 1; })
	.finally(() => knex.destroy());
