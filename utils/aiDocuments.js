'use strict';

// Jewel AI documents: a long answer written as a page instead of a chat bubble.
// - The model asks for one with a header line (parseHeader) before its short chat reply.
// - The finished page and its Markdown go to S3 under uploads/aidocs/<userId>/<docId>/, like
//   chat media: any signed-in user holding the prefix gets a short-lived download URL, and the
//   bucket's lifecycle rule deletes them after 7 days (ChatServerConf infra/s3/uploads-lifecycle.json).
// - The server's role can't delete objects, so deletion and reset overwrite them with empty
//   files (as deleteProfilePic does); the lifecycle rule removes them later.

let crypto = require('crypto');
let { GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
let { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

let knex = require('../db/knex');
let { s3, BUCKET } = require('./s3');
let { DOC_SIZES, DOC_KINDS } = require('./aiCatalog');

const PREFIX = 'uploads/aidocs/';
const PREFIX_RE = /^uploads\/aidocs\/\d{1,10}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/;
const FILES = Object.freeze({
	page: { name: 'page.html', contentType: 'text/html; charset=utf-8' },
	source: { name: 'source.md', contentType: 'text/markdown; charset=utf-8' }
});
const URL_EXPIRES_SECONDS = 300;

const HEADER_TAG = '@document';
// The header line must arrive within this many characters, or the answer is inline.
const MAX_HEADER_CHARS = 1200;
const MAX_TITLE_CHARS = 120;
const MAX_OUTLINE = 12;
const MAX_SECTION_CHARS = 80;
// More than this share of a document's lines inside code fences, and it's a code document in
// disguise (not refunded, for now).
const MAX_CODE_SHARE = 0.4;

function cleanText(v, max) {
	if (typeof v !== 'string') return '';
	return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Reads the model's `@document {...}` header line.
 * @returns {{ kind, size, title, outline }|null} null when the line isn't a valid header (the
 *   answer is then plain inline text)
 */
function parseHeader(line) {
	let s = String(line || '').trim();
	if (!s.startsWith(HEADER_TAG)) return null;
	let json;
	try {
		json = JSON.parse(s.slice(HEADER_TAG.length).trim());
	} catch (e) {
		return null;
	}
	if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
	if (!DOC_KINDS.includes(json.kind)) return null;
	let size = Object.prototype.hasOwnProperty.call(DOC_SIZES, json.size) ? json.size : 'short';
	let title = cleanText(json.title, MAX_TITLE_CHARS);
	if (!title) return null;
	let outline = Array.isArray(json.outline)
		? json.outline.map(x => cleanText(x, MAX_SECTION_CHARS)).filter(Boolean).slice(0, MAX_OUTLINE)
		: [];
	return { kind: json.kind, size, title, outline };
}

/**
 * Watches the start of a stream for a header line. feed() returns what to pass on as chat text,
 * holding text back only until it knows whether the first line is a header.
 */
class HeaderSniffer {
	constructor() {
		this.buffer = '';
		this.decided = false;
		this.header = null;
	}

	feed(t) {
		if (this.decided) return t;
		this.buffer += t;
		let lead = this.buffer.replace(/^\s+/, '');
		// Not a header as soon as the first characters say so.
		if (lead.length && !HEADER_TAG.startsWith(lead.slice(0, HEADER_TAG.length)) && !lead.startsWith(HEADER_TAG))
			return this._decide(null, this.buffer);
		let nl = lead.indexOf('\n');
		if (nl === -1) {
			if (lead.length > MAX_HEADER_CHARS) return this._decide(null, this.buffer);
			return '';
		}
		let header = parseHeader(lead.slice(0, nl));
		return header ? this._decide(header, lead.slice(nl + 1).replace(/^\s+/, '')) : this._decide(null, this.buffer);
	}

	// End of stream: whatever is held back is chat text (a header line on its own is still read).
	end() {
		if (this.decided) return '';
		let header = parseHeader(this.buffer);
		return header ? this._decide(header, '') : this._decide(null, this.buffer);
	}

	_decide(header, text) {
		this.decided = true;
		this.header = header;
		this.buffer = '';
		return text;
	}
}

/** Share of a document's non-blank lines that sit inside code fences. */
function codeShare(source) {
	let inFence = false, code = 0, total = 0;
	for (let line of String(source).split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
		if (!line.trim()) continue;
		total++;
		if (inFence) code++;
	}
	return total ? code / total : 0;
}

function prefixFor(userId, docId) {
	return `${PREFIX}${userId}/${docId}/`;
}

function newDocId() {
	return crypto.randomUUID();
}

async function upload(prefix, { html, source }) {
	await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: prefix + FILES.page.name, Body: html, ContentType: FILES.page.contentType }));
	await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: prefix + FILES.source.name, Body: source, ContentType: FILES.source.contentType }));
}

/**
 * A short-lived GET URL for one of a document's files. No ownership check, the same trust model
 * as chat media (controllers/uploads.js getDownloadUrl): the prefix holds a random UUID.
 * @returns {Promise<string|null>} null for a prefix or file that isn't a document's
 */
async function downloadUrl(prefix, file) {
	if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) return null;
	if (typeof file !== 'string' || !Object.prototype.hasOwnProperty.call(FILES, file)) return null;
	return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: prefix + FILES[file].name }), { expiresIn: URL_EXPIRES_SECONDS });
}

/** Overwrites every document file of this user with an empty one. Throws if S3 fails. */
async function blankUserDocuments(userId) {
	let prefixes = await knex('ai_documents').where({ user_id: userId }).pluck('s3_prefix');
	for (let prefix of prefixes) {
		if (!PREFIX_RE.test(prefix)) continue;
		for (let f of Object.values(FILES))
			await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: prefix + f.name, Body: '', ContentType: f.contentType }));
	}
	return prefixes.length;
}

module.exports = {
	parseHeader, HeaderSniffer, codeShare, prefixFor, newDocId, upload, downloadUrl, blankUserDocuments,
	PREFIX, FILES, MAX_CODE_SHARE, HEADER_TAG
};
