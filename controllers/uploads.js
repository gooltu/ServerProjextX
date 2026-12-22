'use strict'

let crypto = require('crypto');
let { s3, BUCKET, GIFT_IMAGE_PREFIX, GIFT_IMAGE_NAME_RE } = require('../utils/s3');

const EXPIRES_SECONDS = 300;
const CONTENT_TYPE_RE = /^(image|video|audio)\/[\w.+-]+$/;
const IMAGE_CONTENT_TYPE_RE = /^image\/[\w.+-]+$/;

function profilePicKey(userId) {
	return `uploads/${userId}/profile`;
}

const GIFT_IMAGE_EXPIRES_SECONDS = 3600;

let uploads = module.exports;

function sanitizeFilename(filename) {
	let base = String(filename).split(/[\\/]/).pop();            // strip any path components
	base = base.replace(/[^a-zA-Z0-9._-]/g, '_');                 // safe charset only
	if (base.length > 200) base = base.slice(base.length - 200);  // cap length, keep extension
	return base;
}

uploads.getUploadUrl = function (req, res, next) {

	let filename = req.body.filename;
	let contentType = req.body.contentType;

	if (!filename || typeof filename !== 'string') {
		return next(new Error('Invalid Data: filename is required'));
	}

	if (!contentType || typeof contentType !== 'string' || !CONTENT_TYPE_RE.test(contentType)) {
		return next(new Error('Invalid Data: contentType must be image/*, video/*, or audio/*'));
	}

	let key = `uploads/${req.user.id}/${crypto.randomUUID()}-${sanitizeFilename(filename)}`;

	s3.getSignedUrlPromise('putObject', {
		Bucket: BUCKET,
		Key: key,
		ContentType: contentType,
		Expires: EXPIRES_SECONDS
	})
		.then(uploadUrl => res.json({ error: false, uploadUrl, key }))
		.catch(err => next(err));

};

// No ownership check: chat attachments are uploaded by the sender but need
// to be fetched by the recipient, and this DB has no messages/conversation
// table to verify "is req.user actually a participant here" — delivery
// happens over the separate MongooseIM/XMPP layer, invisible to this API.
// Any authenticated user who knows the exact (unguessable, UUID-bearing)
// key can get a download URL for it — same trust model as the profile pic
// download endpoint.
uploads.getDownloadUrl = function (req, res, next) {

	let key = req.body.key;

	if (!key || typeof key !== 'string') {
		return next(new Error('Invalid Data: key is required'));
	}

	s3.getSignedUrlPromise('getObject', { Bucket: BUCKET, Key: key, Expires: EXPIRES_SECONDS })
		.then(downloadUrl => res.json({ error: false, downloadUrl }))
		.catch(err => next(err));

};

// Profile pic uses a fixed, deterministic key per user (no UUID) — there's
// only ever one canonical profile pic per user, so the key never needs to
// be stored anywhere; each new upload simply overwrites the previous one.
uploads.getProfilePicUploadUrl = function (req, res, next) {

	let contentType = req.body.contentType;

	if (!contentType || typeof contentType !== 'string' || !IMAGE_CONTENT_TYPE_RE.test(contentType)) {
		return next(new Error('Invalid Data: contentType must be image/*'));
	}

	let key = profilePicKey(req.user.id);

	s3.getSignedUrlPromise('putObject', {
		Bucket: BUCKET,
		Key: key,
		ContentType: contentType,
		Expires: EXPIRES_SECONDS
	})
		.then(uploadUrl => res.json({ error: false, uploadUrl, key }))
		.catch(err => next(err));

};

// Removes the caller's own profile pic by overwriting its fixed key with an
// empty object. That destroys the photo with the PutObject grant the server
// already has (it has no DeleteObject), and getProfilePicDownloadUrl treats an
// empty object as "no photo". The next upload simply overwrites it again.
// Other users' devices keep their cached copy until their hourly cache bucket
// rolls over.
uploads.deleteProfilePic = function (req, res, next) {

	s3.putObject({ Bucket: BUCKET, Key: profilePicKey(req.user.id), Body: '', ContentType: 'image/jpeg' }).promise()
		.then(() => res.json({ error: false }))
		.catch(err => next(err));

};

// Profile pics are visible to any authenticated user (contacts/leaderboard
// display them), so unlike getDownloadUrl there is no ownership check —
// any logged-in user can request any user's profile pic URL.
uploads.getProfilePicDownloadUrl = function (req, res, next) {

	let userId = req.body.userId !== undefined && req.body.userId !== null ? req.body.userId : req.user.id;

	if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) {
		return next(new Error('Invalid Data: userId must be a positive integer'));
	}

	let key = profilePicKey(userId);

	// HEAD first (covered by the GetObject grant): a never-uploaded pic is
	// missing and a removed one is empty (see deleteProfilePic). Either way,
	// say so instead of signing a URL that can't load an image.
	s3.headObject({ Bucket: BUCKET, Key: key }).promise()
		.then(head => {
			if (!head.ContentLength) return res.json({ error: true, message: 'No profile picture' });
			return s3.getSignedUrlPromise('getObject', { Bucket: BUCKET, Key: key, Expires: EXPIRES_SECONDS })
				.then(downloadUrl => res.json({ error: false, downloadUrl }));
		})
		.catch(err => {
			if (err && (err.code === 'NotFound' || err.statusCode === 404)) {
				return res.json({ error: true, message: 'No profile picture' });
			}
			next(err);
		});

};

// Public, unauthenticated: gifttasks.product_pic stores this endpoint's
// stable URL (copied into allgifts on redemption and shown by the game app
// as a plain image URL), and an <Image> can't send an Authorization header.
// The bucket stays private - this just redirects to a short-lived presigned
// GET. Gift images aren't secret, and the UUID name can't be enumerated.
uploads.getGiftImage = function (req, res, next) {

	let name = req.params.name;

	if (!GIFT_IMAGE_NAME_RE.test(name)) {
		return res.sendStatus(404);
	}

	s3.getSignedUrlPromise('getObject', { Bucket: BUCKET, Key: GIFT_IMAGE_PREFIX + name, Expires: GIFT_IMAGE_EXPIRES_SECONDS })
		.then(url => {
			// Cache the redirect for less time than the signed URL lives.
			res.set('Cache-Control', 'public, max-age=1800');
			res.redirect(302, url);
		})
		.catch(err => next(err));

};
