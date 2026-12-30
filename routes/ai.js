'use strict';

// Jewel AI (controllers/ai.js), mounted at /ai/. Every route needs the player JWT and, when
// APP_CHECK_ENABLED is on, an App Check token. AI_ENABLED=true is required.

var express = require('express');
var router = express.Router();
var passport = require('passport');
var { rateLimit, MemoryStore } = require('express-rate-limit');

var config = require('../utils/config');
var requireAppCheck = require('../utils/appCheck');
var controller = require('../controllers');

router.use(function (req, res, next) {
	if (!config.aiEnabled)
		return res.status(503).json({ error: true, code: 'ai_disabled', message: 'Jewel AI is not available' });
	next();
});
router.use(passport.authenticate('jwt', { session: false }));
router.use(requireAppCheck);

// Per player (not per IP): many players share carrier NAT addresses. In memory, per instance.
var stores = [];
function perUser(windowMs, limit) {
	var store = new MemoryStore();
	stores.push(store);
	return rateLimit({
		windowMs, limit, store, standardHeaders: true, legacyHeaders: false,
		keyGenerator: (req) => 'u' + req.user.id,
		validate: { keyGeneratorIpFallback: false },
		handler: (req, res) => res.status(429).json({ error: true, code: 'rate_limited', message: 'Too many requests, slow down' })
	});
}
var chatPerMinute = perUser(60 * 1000, 6);
var chatPerHour = perUser(60 * 60 * 1000, 120);
var holdsPerMinute = perUser(60 * 1000, 3);

router.get('/models', controller.ai.getModels);
router.get('/wallet', controller.ai.getWallet);
router.get('/wallet/history', controller.ai.getHistory);
router.post('/holds', holdsPerMinute, controller.ai.createHold);
router.delete('/holds/:id', controller.ai.cancelHold);
router.post('/chat', chatPerMinute, chatPerHour, controller.ai.chat);
router.post('/documents/url', perUser(60 * 1000, 60), controller.ai.documentUrl);

module.exports = router;

// For tests: user ids repeat after each table truncate.
module.exports.resetRateLimits = function () {
	return Promise.all(stores.map(s => s.resetAll()));
};
