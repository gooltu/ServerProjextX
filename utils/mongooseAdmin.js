'use strict';

let fetch = require('node-fetch');
let { EC2Client, DescribeInstancesCommand } = require('@aws-sdk/client-ec2');
let { fromInstanceMetadata } = require('@aws-sdk/credential-providers');
let config = require('./config');

// Thin client for MongooseIM's admin GraphQL API (mongoose_graphql_handler, schema_endpoint
// "admin", on its own 5551 listener - see ChatServerConf/conf/mongooseim.toml). Used by account
// deletion and the admin full reset.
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
		ec2 = new EC2Client({ region: process.env.AWS_REGION, credentials: fromInstanceMetadata() });
	return ec2;
}

async function adminUrls() {
	if (config.mongooseAdminUrl)
		return [config.mongooseAdminUrl];

	const res = await ec2Client().send(new DescribeInstancesCommand({
		Filters: [
			{ Name: 'tag:aws:autoscaling:groupName', Values: [config.mongooseAdminAsgName] },
			{ Name: 'instance-state-name', Values: ['running'] }
		]
	}));
	const ips = [];
	for (const r of res.Reservations || [])
		for (const i of r.Instances || [])
			if (i.PrivateIpAddress) ips.push(i.PrivateIpAddress);
	if (!ips.length)
		throw new Error(`MongooseIM admin API: no running instances in ASG ${config.mongooseAdminAsgName}`);
	return ips.map(ip => `http://${ip}:${config.mongooseAdminPort}/api/graphql`);
}

// opts.partial: return { data, errors } instead of throwing on field errors, for read-only
// queries where one missing piece (e.g. no vCard) shouldn't hide the rest.
async function graphql(query, variables, opts = {}) {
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
	if (opts.partial && json.data)
		return { data: json.data, errors: json.errors || [] };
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

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescapeXml(s) {
	return s.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-f]+|#\d+);/gi, (m, e) => {
		if (e[0] === '#')
			return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
		return XML_ENTITIES[e.toLowerCase()];
	});
}
function xmlAttr(xml, name) {
	let m = xml.match(new RegExp(`^<message[^>]*\\s${name}=(['"])(.*?)\\1`));
	return m ? unescapeXml(m[2]) : null;
}
const bare = (jid) => (jid ? String(jid).split('/')[0] : null);

// Recent archived messages are MAM pages; the admin API caps a page at 50.
const RECENT_MESSAGES = 50;

/**
 * Read-only snapshot of what MongooseIM holds for a user: roster, MUC Light rooms, the most
 * recent archived messages (at most 50), live sessions and vCard. Never throws for a missing
 * piece; `errors` lists the parts that couldn't be read.
 */
async function getUserOverview(userId) {
	const user = `${userId}@${config.xmppDomain}`;
	const { data, errors } = await graphql(
		`query Overview($user: JID!) {
			account { checkUser(user: $user) { exist } }
			roster { listContacts(user: $user) { jid name subscription ask groups } }
			muc_light { listUserRooms(user: $user) }
			stanza { getLastMessages(caller: $user, limit: ${RECENT_MESSAGES}) { stanzas { sender timestamp stanza_id stanza } } }
			session { listUserSessions(user: $user) { ip connection uptime } }
			vcard { getVcard(user: $user) { formattedName nickname } }
		}`,
		{ user },
		{ partial: true }
	);

	const stanzas = (data.stanza && data.stanza.getLastMessages && data.stanza.getLastMessages.stanzas) || [];
	const messages = stanzas.map((s) => {
		const xml = s.stanza || '';
		const body = xml.match(/<body>([\s\S]*?)<\/body>/);
		return {
			id: s.stanza_id,
			timestamp: s.timestamp,
			from: bare(s.sender),
			to: bare(xmlAttr(xml, 'to')),
			type: xmlAttr(xml, 'type'),
			body: body ? unescapeXml(body[1]) : null
		};
	}).reverse(); // newest first

	return {
		jid: user,
		exists: Boolean(data.account && data.account.checkUser && data.account.checkUser.exist),
		contacts: (data.roster && data.roster.listContacts) || [],
		rooms: (data.muc_light && data.muc_light.listUserRooms) || [],
		messages,
		messagesTruncated: stanzas.length >= RECENT_MESSAGES,
		sessions: (data.session && data.session.listUserSessions) || [],
		// No vCard is the normal case, not an error.
		vcard: (data.vcard && data.vcard.getVcard) || null,
		errors: errors
			.filter((e) => !(e.extensions && e.extensions.code === 'vcard_not_found'))
			.map((e) => `${(e.path || []).join('.')}: ${e.message}`)
	};
}

/** Disconnects every live session of the user. Returns how many were kicked. */
async function kickUser(userId, reason) {
	const data = await graphql(
		'mutation Kick($user: BareJID!, $reason: String!) { session { kickUser(user: $user, reason: $reason) { kicked } } }',
		{ user: `${userId}@${config.xmppDomain}`, reason }
	);
	const results = (data && data.session && data.session.kickUser) || [];
	return results.filter((r) => r.kicked).length;
}

module.exports = { removeUser, getUserOverview, kickUser, graphql };
