'use strict';

// Thin client for the Google Play Developer API (androidpublisher v3), one-time products only.
// Auth: a service-account JWT (utils/config.js play*). Calls go through node-fetch.

let fetch = require('node-fetch');
let { JWT } = require('google-auth-library');

let config = require('./config');

const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

class NotConfiguredError extends Error {}
class InvalidTokenError extends Error {}
class PlayApiError extends Error {
	constructor(message, status) { super(message); this.status = status; }
}

let jwtClient = null;
let jwtKey = null;

function isConfigured() {
	return Boolean(config.playPackageName && config.playClientEmail && config.playPrivateKey);
}

function getJwtClient() {
	let key = config.playClientEmail + '|' + config.playPrivateKey;
	if (!jwtClient || jwtKey !== key) {
		jwtClient = new JWT({
			email: config.playClientEmail,
			key: config.playPrivateKey.replace(/\\n/g, '\n'),
			scopes: [SCOPE]
		});
		jwtKey = key;
	}
	return jwtClient;
}

async function call(method, path, query) {
	if (!isConfigured())
		throw new NotConfiguredError('Google Play billing is not configured');

	let { token } = await getJwtClient().getAccessToken();
	let url = `${BASE}/${encodeURIComponent(config.playPackageName)}/purchases${path}`;
	if (query) {
		let qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null)).toString();
		if (qs) url += '?' + qs;
	}

	let res;
	try {
		res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
	} catch (err) {
		// node-fetch puts the URL, and so the purchase token, in its message. Keep it out of logs.
		throw new PlayApiError(`Google Play API request failed: ${err.type || err.code || 'network error'}`, 503);
	}
	let text = await res.text();

	if (res.status === 400 || res.status === 404 || res.status === 410)
		throw new InvalidTokenError(`Google Play rejected the purchase token (HTTP ${res.status})`);
	if (!res.ok)
		throw new PlayApiError(`Google Play API HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);

	return text ? JSON.parse(text) : {};
}

function tokenPath(productId, purchaseToken) {
	return `/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
}

// https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/get
// Relevant fields: purchaseState (0 purchased, 1 canceled, 2 pending), consumptionState
// (0 not yet, 1 consumed), orderId, purchaseTimeMillis, purchaseType (0 test), quantity,
// obfuscatedExternalAccountId.
function getProductPurchase(productId, purchaseToken) {
	return call('GET', tokenPath(productId, purchaseToken));
}

// Consuming also acknowledges the purchase.
function consumeProductPurchase(productId, purchaseToken) {
	return call('POST', tokenPath(productId, purchaseToken) + ':consume');
}

// https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.voidedpurchases/list
// type=0: one-time products only. Returns { voidedPurchases: [...], tokenPagination: { nextPageToken } }.
function listVoidedPurchases({ startTime, pageToken } = {}) {
	return call('GET', '/voidedpurchases', { type: 0, startTime, token: pageToken, maxResults: 1000 });
}

module.exports = {
	isConfigured,
	getProductPurchase,
	consumeProductPurchase,
	listVoidedPurchases,
	NotConfiguredError,
	InvalidTokenError,
	PlayApiError
};
