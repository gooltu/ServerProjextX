'use strict'

// Google Play Billing endpoints. See CLAUDE.md "Google Play Billing" and utils/playPurchases.js.

let crypto = require('crypto');

let knex = require('../db/knex');
let config = require('../utils/config');
let googlePlay = require('../utils/googlePlay');
let { PRODUCTS, getProduct } = require('../utils/iapCatalog');
let { creditPurchase, revokePurchase, PurchaseError } = require('../utils/playPurchases');

let iap = module.exports;

const MAX_TOKEN_LENGTH = 2000;
const PRODUCT_TYPE_ONE_TIME = 2; // RTDN voidedPurchaseNotification.productType
const ONE_TIME_PURCHASED = 1; // RTDN oneTimeProductNotification.notificationType

// GET /iap/products
iap.getProducts = function (req, res) {
	let products = Object.entries(PRODUCTS).map(([productId, grant]) => ({ productId, grant }));
	return res.json({ error: false, products });
};

// POST /iap/google/verify { productId, purchaseToken }
iap.verifyGooglePurchase = async function (req, res, next) {
	let { productId, purchaseToken } = req.body || {};

	if (typeof productId !== 'string' || !getProduct(productId))
		return res.status(400).json({ error: true, message: 'Unknown productId' });
	if (typeof purchaseToken !== 'string' || !purchaseToken || purchaseToken.length > MAX_TOKEN_LENGTH)
		return res.status(400).json({ error: true, message: 'Invalid purchaseToken' });
	if (!googlePlay.isConfigured())
		return res.status(503).json({ error: true, message: 'Purchases are unavailable' });

	try {
		let out = await creditPurchase(req.user.id, productId, purchaseToken);
		if (out.result === 'pending')
			return res.status(202).json({ error: false, credited: false, pending: true });
		return res.json({ error: false, credited: true, alreadyProcessed: out.result === 'already', balances: out.balances });
	} catch (err) {
		if (err instanceof PurchaseError)
			return res.status(err.status).json({ error: true, message: err.message });
		if (err instanceof googlePlay.NotConfiguredError)
			return res.status(503).json({ error: true, message: 'Purchases are unavailable' });
		return next(err);
	}
};

function secretMatches(given) {
	let expected = config.playRtdnSecret;
	if (!expected || typeof given !== 'string') return false;
	let a = Buffer.from(given);
	let b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function decodeEnvelope(body) {
	let data = body && body.message && body.message.data;
	if (typeof data !== 'string') return null;
	try {
		return JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
	} catch (e) {
		return null;
	}
}

// Credits a purchase the client never verified (app closed, or a pending purchase that later
// completed). Needs obfuscatedExternalAccountId to know whose it is.
async function creditFromNotification(productId, purchaseToken) {
	if (!getProduct(productId)) {
		console.warn('RTDN: purchase of unknown product', productId);
		return;
	}
	let purchase;
	try {
		purchase = await googlePlay.getProductPurchase(productId, purchaseToken);
	} catch (err) {
		if (err instanceof googlePlay.InvalidTokenError) return;
		throw err;
	}
	let accountId = purchase.obfuscatedExternalAccountId;
	if (!accountId || !/^\d+$/.test(accountId)) {
		console.warn('RTDN: purchase has no account id, left for the client to verify', purchase.orderId);
		return;
	}
	let userId = Number(accountId);
	let user = await knex('jcusers').where({ id: userId }).first('id');
	if (!user) {
		console.warn('RTDN: purchase for unknown user', userId, purchase.orderId);
		return;
	}
	try {
		let out = await creditPurchase(userId, productId, purchaseToken, purchase);
		console.log(`RTDN: purchase ${purchase.orderId} for user ${userId}: ${out.result}`);
	} catch (err) {
		if (err instanceof PurchaseError) {
			console.warn(`RTDN: purchase ${purchase.orderId} not credited: ${err.message}`);
			return;
		}
		throw err;
	}
}

// POST /play/rtdn/:secret - Google Play Real-Time Developer Notifications via a Pub/Sub push
// subscription. Answers 2xx once handled (Pub/Sub acks), 500 on transient errors (redelivered).
iap.rtdn = async function (req, res) {
	if (!secretMatches(req.params.secret))
		return res.status(404).json({ error: true, message: 'Not Found' });

	let n = decodeEnvelope(req.body);
	if (!n) return res.status(400).json({ error: true, message: 'Bad Pub/Sub envelope' });

	if (config.playPackageName && n.packageName && n.packageName !== config.playPackageName) {
		console.warn('RTDN: notification for another package', n.packageName);
		return res.status(204).end();
	}

	try {
		if (n.voidedPurchaseNotification) {
			let v = n.voidedPurchaseNotification;
			if (v.productType === undefined || v.productType === PRODUCT_TYPE_ONE_TIME) {
				let out = await revokePurchase({ purchaseToken: v.purchaseToken, orderId: v.orderId });
				console.log(`RTDN: voided ${v.orderId}: ${out.revoked ? 'revoked' : 'nothing to revoke'}`, out.shortfall || '');
			}
		} else if (n.oneTimeProductNotification) {
			let o = n.oneTimeProductNotification;
			if (o.notificationType === ONE_TIME_PURCHASED && googlePlay.isConfigured())
				await creditFromNotification(o.sku, o.purchaseToken);
		}
		// testNotification, subscriptionNotification: nothing to do.
		return res.status(204).end();
	} catch (err) {
		console.error('RTDN handling failed:', err);
		return res.status(500).json({ error: true, message: 'Retry later' });
	}
};
