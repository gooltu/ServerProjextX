'use strict'

let knex = require('../db/knex');
let config = require('../utils/config');
let jwt = require('jsonwebtoken');

let crypto = require('crypto');
let getFirebaseAdmin = require('../utils/firebaseAdmin');
let { buildFcmMessage, parseSender } = require('../utils/buildFcmMessage');

let mongooseim = module.exports;

mongooseim.user_exists = function (req, res, next) {


	res.contentType = "text/plain";

	knex('jcusers').where({ id: req.query.user }).select('id')
		.then((user) => {

			if (user.length > 0)
				return res.send(true);

			else
				return res.send(false);

		})
		.catch(err => {
			next(err)
		})



	// res.contentType = "text/plain";
	// console.log('USER_EXIST');
	// 	console.log(req.url);
	// 	console.log('user:'+req.query.user);
	// 	console.log('server:'+req.query.server);
	// 	console.log('pass:'+req.query.pass);

	//  return res.send(true);

};

mongooseim.check_password = function (req, res, next) {

	res.contentType = "text/plain";

	knex('jcusers').where({ id: req.query.user }).select('id', 'scode')
		.then((user) => {

			if (user.length > 0) {

				console.log('scode:' + user[0].scode)

				jwt.sign({ id: user[0].id, scode: user[0].scode }, config.secret, { noTimestamp: true }, (err, token) => {

					if (err)
						next(err);


					console.log('token:' + token)
					console.log('pass:' + req.query.pass)

					if (token === req.query.pass)
						return res.send(true);
					else
						return res.send(false);

				});

			} else {

				return res.send(false);

			}

		})
		.catch(err => {
			next(err)
		})

	// res.contentType = "text/plain";
	// console.log('CHECK_PASSWORD');	
	// 	console.log(req.url);
	// 	console.log('user:'+req.query.user);
	// 	console.log('server:'+req.query.server);
	// 	console.log('pass:'+req.query.pass);	  
	//  return res.send(true);

};

mongooseim.get_password = function (req, res, next) {

	res.contentType = "text/plain";

	knex('jcusers').where({ id: req.query.user }).select('id', 'scode')
		.then((user) => {

			if (user.length > 0) {

				console.log(user[0].scode)

				jwt.sign({ id: user[0].id, scode: user[0].scode }, config.secret, { noTimestamp: true }, (err, token) => {

					if (err)
						next(err);


					return res.send(token);

				});

			} else {

				return res.send('');

			}

		})
		.catch(err => {
			next(err)
		})


	// console.log(req.url);
	// console.log('user:'+req.query.user);
	// console.log('server:'+req.query.server);
	// console.log('pass:'+req.query.pass);

	// return res.send('pass')

};


// MongooseIM HTTP-auth contract: remove_user (POST, url-encoded user/server/pass).
// Called by MongooseIM when an admin runs account.removeUser for a JewelChat user
// (utils/processDeletion.js). MongooseIM only runs its own remove_user hook (MAM,
// roster, MUC Light, vCard, push-subscription cleanup) if this returns success,
// so it must answer 204 while the jcusers row still exists - the game-server row
// itself is deleted afterwards by utils/deleteUser.js, not here.
mongooseim.remove_user = function (req, res, next) {

	let body = req.body;
	if (typeof body === 'string')
		body = Object.fromEntries(new URLSearchParams(body));
	const user = (body && body.user) || req.query.user;
	if (!user)
		return res.status(400).set('Content-Length', '0').end();

	knex('jcusers').where({ id: user }).first('id')
		.then((row) => {
			if (!row)
				return res.status(404).set('Content-Length', '0').end();
			return res.status(204).set('Content-Length', '0').end();
		})
		.catch(err => next(err));

};

function secretMatches(given) {
	const expected = config.pushPathSecret;
	if (!expected || typeof given !== 'string') return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isFirebaseConfigured() {
	return Boolean(process.env.project_id && process.env.private_key && process.env.client_email);
}

// POST /mongooseim/pushnotification/:pushSecret/v3/notification/:deviceid
// Called by mod_push_service_mongoosepush (via mod_event_pusher.push / XEP-0357)
// when a message arrives for a user with no live session. :deviceid is the FCM
// registration token the app put in its <enable/> publish-options form.
// Always answers 200 for anything that isn't a caller error, so MongooseIM
// doesn't log-spam/retry on per-device FCM failures (stale tokens etc.).
mongooseim.pushnotificationv3 = function (req, res, next) {

	if (!secretMatches(req.params.pushSecret))
		return res.status(404).json({ error: true, message: 'Not Found' });

	const deviceToken = req.params.deviceid;
	const payload = req.body || {};
	const sender = parseSender(payload.alert && payload.alert.title);

	const lookupName = sender.senderUserId && /^\d+$/.test(sender.senderUserId)
		? knex('jcusers').where({ id: sender.senderUserId }).first('name').then(row => (row && row.name) || null)
		: Promise.resolve(null);

	lookupName
		.then(senderName => {
			const message = buildFcmMessage({ deviceToken, payload, senderName });
			if (!message) {
				console.warn('push: unusable payload', JSON.stringify(payload));
				return null;
			}
			if (!isFirebaseConfigured()) {
				console.warn('push: Firebase service account not configured, dropping push for', sender.bareJid);
				return null;
			}
			return getFirebaseAdmin().messaging().send(message)
				.catch(err => {
					const code = err && (err.code || (err.errorInfo && err.errorInfo.code));
					if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
						console.warn('push: stale FCM token, dropping');
						return null;
					}
					console.error('push: FCM send failed', code || err.message);
					return null;
				});
		})
		.then(() => res.json({ error: false }))
		.catch(err => next(err));

};
