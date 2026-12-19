'use strict';

// Google Play in-app products (all consumables) -> what one unit grants.
// The ids must match the products created in Play Console. Prices live in Play; the client
// reads them from ProductDetails. Grant keys: diamonds (jeweltype 0), coins (jeweltype 1),
// bombs (scores.bombs).
const PRODUCTS = Object.freeze({
	diamonds_10: Object.freeze({ diamonds: 10 }),
	diamonds_60: Object.freeze({ diamonds: 60 }),
	diamonds_150: Object.freeze({ diamonds: 150 }),
	coins_1000: Object.freeze({ coins: 1000 }),
	coins_5000: Object.freeze({ coins: 5000 }),
	bombs_1: Object.freeze({ bombs: 1 }),
	bombs_5: Object.freeze({ bombs: 5 })
});

const JEWELTYPE_BY_GRANT = Object.freeze({ diamonds: 0, coins: 1 });

function getProduct(productId) {
	return Object.prototype.hasOwnProperty.call(PRODUCTS, productId) ? PRODUCTS[productId] : null;
}

module.exports = { PRODUCTS, JEWELTYPE_BY_GRANT, getProduct };
