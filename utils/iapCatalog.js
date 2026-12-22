'use strict';

// Google Play in-app products (all consumables) -> what one unit grants.
// The ids must match the products created in Play Console, and the app's
// src/services/purchaseCatalog.ts. Prices live in Play; the client reads them from Play.
// Grant keys: diamonds (jeweltype 0), coins (jeweltype 1).
const PRODUCTS = Object.freeze({
	diamond_1: Object.freeze({ diamonds: 1 }),
	diamonds_5: Object.freeze({ diamonds: 5 }),
	diamonds_10: Object.freeze({ diamonds: 10 }),
	coins_50: Object.freeze({ coins: 50 }),
	coins_100: Object.freeze({ coins: 100 }),
	coins_500: Object.freeze({ coins: 500 })
});

const JEWELTYPE_BY_GRANT = Object.freeze({ diamonds: 0, coins: 1 });

function getProduct(productId) {
	return Object.prototype.hasOwnProperty.call(PRODUCTS, productId) ? PRODUCTS[productId] : null;
}

module.exports = { PRODUCTS, JEWELTYPE_BY_GRANT, getProduct };
