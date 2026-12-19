'use strict';

// Crediting and revoking Google Play one-time purchases. Shared by controllers/iap.js
// (client verify + RTDN webhook) and scripts/play-reconcile.js.
//
// Rules: every token is re-fetched from Google before anything is credited, each token is
// credited at most once (iap_purchases.token_hash is unique), and the server, never the client,
// consumes the purchase after crediting it.

let crypto = require('crypto');

let knex = require('../db/knex');
let googlePlay = require('./googlePlay');
let { getProduct, JEWELTYPE_BY_GRANT } = require('./iapCatalog');

const PURCHASE_STATE = { PURCHASED: 0, CANCELED: 1, PENDING: 2 };

class PurchaseError extends Error {
	constructor(status, message) { super(message); this.status = status; }
}

function hashToken(purchaseToken) {
	return crypto.createHash('sha256').update(purchaseToken).digest('hex');
}

function parseJson(v) {
	return typeof v === 'string' ? JSON.parse(v) : v;
}

async function getBalances(userId, db = knex) {
	let [jewels, scores] = await Promise.all([
		db('jewels').where({ user_id: userId }).whereIn('jeweltype_id', [0, 1]).select('jeweltype_id', 'count'),
		db('scores').where({ user_id: userId }).first('bombs')
	]);
	let byType = new Map(jewels.map(j => [j.jeweltype_id, j.count]));
	return {
		diamonds: byType.get(0) || 0,
		coins: byType.get(1) || 0,
		bombs: scores ? scores.bombs : 0
	};
}

function logTable(grantKey) {
	return grantKey === 'diamonds' ? 'diamondlog' : 'coinlog';
}

async function applyGrant(trx, userId, grant, orderId) {
	for (let [key, amount] of Object.entries(grant)) {
		if (key === 'bombs') {
			let n = await trx('scores').where({ user_id: userId }).increment('bombs', amount);
			if (!n) throw new PurchaseError(409, 'Game not initialized for this user');
			continue;
		}
		let jeweltype_id = JEWELTYPE_BY_GRANT[key];
		let n = await trx('jewels').where({ user_id: userId, jeweltype_id })
			.increment({ count: amount, total_count: amount });
		if (!n) await trx('jewels').insert({ user_id: userId, jeweltype_id, count: amount, total_count: amount });
		await trx(logTable(key)).insert({ user_id: userId, count: amount, logtext: `Google Play purchase ${orderId || ''}`.trim() });
	}
}

async function tryConsume(row) {
	try {
		await googlePlay.consumeProductPurchase(row.product_id, row.purchase_token);
		await knex('iap_purchases').where({ id: row.id }).update({ consumed_at: new Date() });
		return true;
	} catch (err) {
		console.error(`Google Play consume failed for iap_purchases ${row.id}:`, err.message);
		return false;
	}
}

/**
 * Verifies a purchase token with Google and credits it to userId, once.
 * @param {object} [prefetched] a purchase already fetched from Google for this token
 * @returns {Promise<{ result: 'credited'|'already'|'pending', balances?: object }>}
 * @throws PurchaseError (status 400/403/409), googlePlay.NotConfiguredError, transient errors
 */
async function creditPurchase(userId, productId, purchaseToken, prefetched) {
	let product = getProduct(productId);
	if (!product) throw new PurchaseError(400, 'Unknown product');

	let token_hash = hashToken(purchaseToken);

	let existing = await knex('iap_purchases').where({ token_hash }).first();
	if (existing) return handleExisting(existing, userId);

	let purchase = prefetched;
	if (!purchase) {
		try {
			purchase = await googlePlay.getProductPurchase(productId, purchaseToken);
		} catch (err) {
			if (err instanceof googlePlay.InvalidTokenError) throw new PurchaseError(400, 'Invalid purchase token');
			throw err;
		}
	}

	if (purchase.purchaseState === PURCHASE_STATE.PENDING) return { result: 'pending' };
	if (purchase.purchaseState !== PURCHASE_STATE.PURCHASED) throw new PurchaseError(400, 'Purchase is not completed');

	if (purchase.obfuscatedExternalAccountId && purchase.obfuscatedExternalAccountId !== String(userId))
		throw new PurchaseError(403, 'Purchase belongs to another account');

	// Consumed but unknown to us: already redeemed somewhere (or before a reset/deletion).
	if (purchase.consumptionState === 1) throw new PurchaseError(409, 'Purchase was already consumed');

	let quantity = Number.isInteger(purchase.quantity) && purchase.quantity > 0 ? purchase.quantity : 1;
	let grant = {};
	for (let [k, v] of Object.entries(product)) grant[k] = v * quantity;

	let row = {
		user_id: userId,
		product_id: productId,
		purchase_token: purchaseToken,
		token_hash,
		order_id: purchase.orderId || null,
		quantity,
		grant: JSON.stringify(grant),
		is_test: purchase.purchaseType === 0,
		status: 'credited',
		purchase_time: purchase.purchaseTimeMillis ? new Date(Number(purchase.purchaseTimeMillis)) : null
	};

	try {
		await knex.transaction(async trx => {
			let [id] = await trx('iap_purchases').insert(row);
			row.id = id;
			await applyGrant(trx, userId, grant, row.order_id);
		});
	} catch (err) {
		if (err.code === 'ER_DUP_ENTRY') {
			let raced = await knex('iap_purchases').where({ token_hash }).first();
			if (raced) return handleExisting(raced, userId);
		}
		throw err;
	}

	await tryConsume(row);
	return { result: 'credited', balances: await getBalances(userId) };
}

async function handleExisting(existing, userId) {
	if (existing.user_id !== userId) throw new PurchaseError(409, 'Purchase belongs to another account');
	if (existing.status === 'revoked') throw new PurchaseError(409, 'Purchase was refunded');
	if (!existing.consumed_at) await tryConsume(existing);
	return { result: 'already', balances: await getBalances(userId) };
}

/**
 * Takes back what a voided (refunded / charged back) purchase granted. Balances never go
 * below zero; whatever couldn't be taken back is recorded in revoke_shortfall. Idempotent.
 * @returns {Promise<{ revoked: boolean, shortfall?: object }>}
 */
async function revokePurchase({ purchaseToken, orderId }) {
	let where = purchaseToken ? { token_hash: hashToken(purchaseToken) } : orderId ? { order_id: orderId } : null;
	if (!where) return { revoked: false };

	return knex.transaction(async trx => {
		let row = await trx('iap_purchases').where(where).forUpdate().first();
		if (!row || row.status !== 'credited') return { revoked: false };

		let grant = parseJson(row.grant);
		let shortfall = {};

		for (let [key, amount] of Object.entries(grant)) {
			let take;
			if (key === 'bombs') {
				let s = await trx('scores').where({ user_id: row.user_id }).forUpdate().first('bombs');
				take = Math.min(amount, s ? s.bombs : 0);
				if (take > 0) await trx('scores').where({ user_id: row.user_id }).decrement('bombs', take);
			} else {
				let jeweltype_id = JEWELTYPE_BY_GRANT[key];
				let j = await trx('jewels').where({ user_id: row.user_id, jeweltype_id }).forUpdate().first('count', 'total_count');
				take = Math.min(amount, j ? j.count : 0);
				if (take > 0) {
					await trx('jewels').where({ user_id: row.user_id, jeweltype_id })
						.update({ count: j.count - take, total_count: Math.max(0, j.total_count - take) });
					await trx(logTable(key)).insert({ user_id: row.user_id, count: -take, logtext: `Google Play refund ${row.order_id || ''}`.trim() });
				}
			}
			if (take < amount) shortfall[key] = amount - take;
		}

		await trx('iap_purchases').where({ id: row.id }).update({
			status: 'revoked',
			revoked_at: new Date(),
			revoke_shortfall: Object.keys(shortfall).length ? JSON.stringify(shortfall) : null
		});
		return { revoked: true, userId: row.user_id, shortfall };
	});
}

/** Retries consume for credited rows Play hasn't confirmed yet. Returns how many succeeded. */
async function retryPendingConsumes() {
	let rows = await knex('iap_purchases').where({ status: 'credited' }).whereNull('consumed_at').select();
	let ok = 0;
	for (let row of rows) if (await tryConsume(row)) ok++;
	return { attempted: rows.length, consumed: ok };
}

/**
 * Revokes every one-time purchase Google reports as voided since `days` ago (max 30). A backstop
 * for missed RTDN voided notifications.
 */
async function reconcileVoided(days = 30) {
	let startTime = Date.now() - Math.min(days, 30) * 24 * 60 * 60 * 1000;
	let pageToken;
	let seen = 0;
	let revoked = 0;
	do {
		let page = await googlePlay.listVoidedPurchases({ startTime, pageToken });
		for (let v of page.voidedPurchases || []) {
			seen++;
			let out = await revokePurchase({ purchaseToken: v.purchaseToken, orderId: v.orderId });
			if (out.revoked) {
				revoked++;
				console.log(`Revoked ${v.orderId} (user ${out.userId})`, out.shortfall);
			}
		}
		pageToken = page.tokenPagination && page.tokenPagination.nextPageToken;
	} while (pageToken);
	return { seen, revoked };
}

module.exports = {
	creditPurchase,
	reconcileVoided,
	revokePurchase,
	retryPendingConsumes,
	getBalances,
	hashToken,
	PurchaseError,
	PURCHASE_STATE
};
