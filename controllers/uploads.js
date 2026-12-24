'use strict'

let crypto = require('crypto');
let { GetObjectCommand, HeadObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
let { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
let { s3, BUCKET, GIFT_IMAGE_PREFIX, GIFT_IMAGE_NAME_RE } = require('../utils/s3');

const EXPIRES_SECONDS = 300;
const CONTENT_TYPE_RE = /^(image|video|audio)\/[\w.+-]+$/;
const IMAGE_CONTENT_TYPE_RE = /^image\/[\w.+-]+$/;

// Retention. An S3 lifecycle rule deletes each prefix's objects (ChatServerConf
// infra/s3/uploads-lifecycle.json): chat media after 7 days, profile pics after
// 60. Chat media downloads aren't checked here (signing stays free of S3
// calls); a deleted object just fails its GET, which the app shows as
// expired. Profile pics are checked against LastModified below, since that
// endpoint already HEADs the object; S3 runs lifecycle rules once a day and
// can be a day or two late. Change the retention in both places together.
const DAY_MS = 24 * 60 * 60 * 1000;
const PROFILE_PIC_RETENTION_DAYS = 60;
const MEDIA_PREFIX = 'uploads/media/';
const PROFILE_PIC_PREFIX = 'uploads/profiles/';

function isOlderThan(head, days, now = Date.now()) {
	return Boolean(head && head.LastModified) && now - new Date(head.LastModified).getTime() > days * DAY_MS;
}

// Two fixed keys per user: the full photo (shown when someone opens it) and a
// small list-size copy (rows, headers, pickers), so lists never download the
// full photo. Clients that predate the small copy only ever upload the full one.
function profilePicKey(userId) {
	return `${PROFILE_PIC_PREFIX}${userId}/profile`;
}

function profileThumbKey(userId) {
	return `${PROFILE_PIC_PREFIX}${userId}/profile_thumb`;
}

// Where profile pics lived before they moved under PROFILE_PIC_PREFIX. Read
// as a fallback while a user has nothing at the new keys; anything there is
// at least 60 days old once the move is 60 days old, so the fallback can go then.
function legacyProfilePicKey(userId) {
	return `uploads/${userId}/profile`;
}

function legacyProfileThumbKey(userId) {
	return `uploads/${userId}/profile_thumb`;
}

// HEAD a key; a missing key resolves to null instead of rejecting.
//
// S3 answers a missing key with 403 Forbidden, not 404, unless the caller has
// s3:ListBucket (so as not to reveal which keys exist). This server's role has
// only s3:GetObject/s3:PutObject (ChatServerConf infra/iam/roles.tf), so here a
// 403 means "no such object": GetObject covers every key under uploads/. Treating
// only 404 as missing made every request for a user with no photo, and every
// `thumb` request for a photo uploaded without a small copy, answer 500.
// A HEAD error has no body to name it: AWS SDK v3 names a 404 'NotFound' and a
// 403 just 'Unknown', so match the HTTP status.
function headOrNull(key) {
	return s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))
		.catch(err => {
			let status = err && err.$metadata && err.$metadata.httpStatusCode;
			if (err && (err.name === 'NotFound' || status === 404)) return null;
			if (status === 403) return null;
			throw err;
		});
}

// Presigned URLs. Signing is local: it makes no call to S3.
function signedPut(Key, ContentType, expiresIn = EXPIRES_SECONDS) {
	return getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET, Key, ContentType }), { expiresIn });
}

function signedGet(Key, expiresIn = EXPIRES_SECONDS) {
	return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key }), { expiresIn });
}

function hasContent(head) {
	return Boolean(head && head.ContentLength);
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

	let key = `${MEDIA_PREFIX}${req.user.id}/${crypto.randomUUID()}-${sanitizeFilename(filename)}`;

	signedPut(key, contentType)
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

	signedGet(key)
		.then(downloadUrl => res.json({ error: false, downloadUrl }))
		.catch(err => next(err));

};

// Profile pic uses fixed, deterministic keys per user (no UUID): there's
// only ever one canonical photo per user, so the keys never need to be stored
// anywhere; each new upload simply overwrites the previous one. Also signs a
// PUT for the small list-size copy; clients upload the full photo first and
// the small one second (see getProfilePicDownloadUrl's freshness check).
uploads.getProfilePicUploadUrl = function (req, res, next) {

	let contentType = req.body.contentType;

	if (!contentType || typeof contentType !== 'string' || !IMAGE_CONTENT_TYPE_RE.test(contentType)) {
		return next(new Error('Invalid Data: contentType must be image/*'));
	}

	let key = profilePicKey(req.user.id);
	let thumbKey = profileThumbKey(req.user.id);
	let sign = Key => signedPut(Key, contentType);

	Promise.all([sign(key), sign(thumbKey)])
		.then(([uploadUrl, thumbUploadUrl]) => res.json({ error: false, uploadUrl, key, thumbUploadUrl, thumbKey }))
		.catch(err => next(err));

};

// Removes the caller's own profile pic by overwriting its keys (and the
// legacy ones from before the move) with empty objects. That destroys the photo with the PutObject grant the server
// already has (it has no DeleteObject), and getProfilePicDownloadUrl treats an
// empty object as "no photo". The next upload simply overwrites them again.
// Other users' devices notice at their next check (once a day, or when they
// open the chat or profile).
uploads.deleteProfilePic = function (req, res, next) {

	let empty = Key => s3.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body: '', ContentType: 'image/jpeg' }));

	let id = req.user.id;
	Promise.all([profilePicKey(id), profileThumbKey(id), legacyProfilePicKey(id), legacyProfileThumbKey(id)].map(empty))
		.then(() => res.json({ error: false }))
		.catch(err => next(err));

};

// Profile pics are visible to any authenticated user (contacts/leaderboard
// display them), so unlike getDownloadUrl there is no ownership check —
// any logged-in user can request any user's profile pic URL.
//
// `variant: 'thumb'` asks for the small list-size copy. It falls back to the
// full photo when there is no small copy, or when it is older than the full
// one (an older client re-uploaded only the full photo). The answer carries
// `version` (the chosen object's ETag): clients keep their cached file while
// it matches, so an unchanged photo is never downloaded twice. HEADs are
// covered by the GetObject grant. No photo (never uploaded: missing; removed:
// empty; or older than PROFILE_PIC_RETENTION_DAYS) answers `noPicture: true`
// instead of a URL that can't load, and the app shows initials.
//
// Reads the current keys, or the legacy ones when the user has nothing there.
uploads.getProfilePicDownloadUrl = function (req, res, next) {

	let userId = req.body.userId !== undefined && req.body.userId !== null ? req.body.userId : req.user.id;

	if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) {
		return next(new Error('Invalid Data: userId must be a positive integer'));
	}

	let wantThumb = req.body.variant === 'thumb';

	headOrNull(profilePicKey(userId))
		.then(current => current
			? { full: current, fullKey: profilePicKey(userId), thumbKey: profileThumbKey(userId) }
			: headOrNull(legacyProfilePicKey(userId)).then(legacy => ({
				full: legacy, fullKey: legacyProfilePicKey(userId), thumbKey: legacyProfileThumbKey(userId)
			})))
		.then(({ full, fullKey, thumbKey }) => Promise.resolve(wantThumb && hasContent(full) ? headOrNull(thumbKey) : null)
			.then(thumb => {
				if (!hasContent(full) || isOlderThan(full, PROFILE_PIC_RETENTION_DAYS)) {
					return res.json({ error: true, noPicture: true, message: 'No profile picture' });
				}
				let useThumb = hasContent(thumb) && new Date(thumb.LastModified) >= new Date(full.LastModified);
				let key = useThumb ? thumbKey : fullKey;
				let head = useThumb ? thumb : full;
				return signedGet(key)
					.then(downloadUrl => res.json({
						error: false,
						downloadUrl,
						version: head.ETag,
						variant: useThumb ? 'thumb' : 'full'
					}));
			}))
		.catch(err => next(err));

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

	signedGet(GIFT_IMAGE_PREFIX + name, GIFT_IMAGE_EXPIRES_SECONDS)
		.then(url => {
			// Cache the redirect for less time than the signed URL lives.
			res.set('Cache-Control', 'public, max-age=1800');
			res.redirect(302, url);
		})
		.catch(err => next(err));

};
