'use strict';

let fetch = require('node-fetch');
let AWS = require('aws-sdk');
let config = require('./config');

// Thin client for MongooseIM's admin GraphQL API (mongoose_graphql_handler, schema_endpoint
// "admin", on its own 5551 listener - see ChatServerConf/conf/mongooseim.toml). Only what
// account deletion needs.
//
// The admin listener is deliberately not behind the ALB, so in production there's no stable
// hostname. Instead we look up the running instances of the MongooseIM Auto Scaling group and
// call one by private IP (ChatServerConf/infra/app/security_groups.tf allows 5551 only from
// Node app instances). With Mnesia clustering any node can run removeUser.

const REQUEST_TIMEOUT_MS = 10000;

let ec2;
function ec2Client() {
	// Use the instance role explicitly. .env may carry static AWS_ACCESS_KEY_ID /
	// AWS_SECRET_ACCESS_KEY for the S3 uploader user (utils/s3.js), and the SDK's default
	// credential chain would pick those up first. They have no ec2:DescribeInstances.
	if (!ec2)
		ec2 = new AWS.EC2({ region: process.env.AWS_REGION, credentials: new AWS.EC2MetadataCredentials() });
	return ec2;
}

async function adminUrls() {
	if (config.mongooseAdminUrl)
		return [config.mongooseAdminUrl];

	const res = await ec2Client().describeInstances({
		Filters: [
			{ Name: 'tag:aws:autoscaling:groupName', Values: [config.mongooseAdminAsgName] },
			{ Name: 'instance-state-name', Values: ['running'] }
		]
	}).promise();
	const ips = [];
	for (const r of res.Reservations || [])
		for (const i of r.Instances || [])
			if (i.PrivateIpAddress) ips.push(i.PrivateIpAddress);
	if (!ips.length)
		throw new Error(`MongooseIM admin API: no running instances in ASG ${config.mongooseAdminAsgName}`);
	return ips.map(ip => `http://${ip}:${config.mongooseAdminPort}/api/graphql`);
}

async function graphql(query, variables) {
	if (!config.mongooseAdminUser || !config.mongooseAdminPassword)
		throw new Error('MongooseIM admin API not configured (MIM_ADMIN_USER / MIM_ADMIN_PASSWORD)');

	const auth = Buffer.from(`${config.mongooseAdminUser}:${config.mongooseAdminPassword}`).toString('base64');
	const urls = await adminUrls();

	// Move to the next node only when we couldn't connect at all (e.g. an instance that's
	// still booting). Once a node has answered, its answer stands, so a mutation is never
	// sent twice.
	let res, lastErr;
	for (const url of urls) {
		try {
			res = await fetch(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
				body: JSON.stringify({ query, variables }),
				timeout: REQUEST_TIMEOUT_MS
			});
			break;
		} catch (e) {
			lastErr = e;
		}
	}
	if (!res)
		throw new Error(`MongooseIM admin API unreachable: ${lastErr && lastErr.message}`);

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
