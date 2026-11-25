'use strict';

let fetch = require('node-fetch');
let config = require('./config');

// Thin client for MongooseIM's admin GraphQL API (mongoose_graphql_handler, schema_endpoint
// "admin", on the 5280 listener - see ChatServerConf/conf/mongooseim.toml). Only what account
// deletion needs.

async function graphql(query, variables) {
	if (!config.mongooseAdminUser || !config.mongooseAdminPassword)
		throw new Error('MongooseIM admin API not configured (MIM_ADMIN_USER / MIM_ADMIN_PASSWORD)');

	const auth = Buffer.from(`${config.mongooseAdminUser}:${config.mongooseAdminPassword}`).toString('base64');
	const res = await fetch(config.mongooseAdminUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
		body: JSON.stringify({ query, variables })
	});
	const text = await res.text();
	let json;
	try { json = JSON.parse(text); } catch (e) { json = null; }
	if (!res.ok || !json)
		throw new Error(`MongooseIM admin API HTTP ${res.status}: ${text.slice(0, 200)}`);
	if (json.errors && json.errors.length)
		throw new Error(`MongooseIM admin API error: ${json.errors.map(e => e.message).join('; ')}`);
	return json.data;
}

/**
 * Removes <userId>@<xmppDomain> from MongooseIM. This runs MongooseIM's remove_user hook, which
 * clears MAM, roster, MUC Light occupancy, vCard and XEP-0357 push subscriptions. MongooseIM
 * first calls our own HTTP-auth remove_user (controllers/mongooseim.js), so the jcusers row
 * must still exist when this is called.
 *
 * Any error aborts. MongooseIM answers both "unknown user" and "our remove_user refused" with
 * the same not_allowed error, and processDeletion only calls this for a jcusers row that
 * exists, so treating not_allowed as "already gone" could delete game data while the chat
 * archive survives.
 */
async function removeUser(userId) {
	const user = `${userId}@${config.xmppDomain}`;
	const data = await graphql(
		'mutation RemoveUser($user: JID!) { account { removeUser(user: $user) { jid message } } }',
		{ user }
	);
	return data && data.account && data.account.removeUser;
}

module.exports = { removeUser, graphql };
