var express = require('express');
var router = express.Router();

var passport = require('passport');
var rateLimit = require('express-rate-limit').rateLimit;

var config = require('../utils/config');
var controller = require('../controllers');



// CORS for the admin web app only - every other route stays same-origin/mobile-only.
router.use(function (req, res, next) {
	if (config.adminOrigin && req.headers.origin === config.adminOrigin) {
		res.set({
			'Access-Control-Allow-Origin': config.adminOrigin,
			'Access-Control-Allow-Headers': 'Authorization, Content-Type',
			'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
			'Access-Control-Max-Age': '600',
			'Vary': 'Origin'
		});
	}
	if (req.method === 'OPTIONS')
		return res.sendStatus(204);
	next();
});

router.use(function (req, res, next) {
	if (!config.adminSecret)
		return res.status(503).json({ error: true, message: 'Admin auth not configured' });
	next();
});

var loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

var adminAuth = passport.authenticate('admin-jwt', { session: false });



router.post('/login', loginLimiter, controller.admin.login);
router.get('/me', adminAuth, controller.admin.me);

router.get('/users/suspicious', adminAuth, controller.admin.getSuspiciousUsers);
router.get('/users/search', adminAuth, controller.admin.searchUsers);
router.get('/users/names', adminAuth, controller.admin.getUserNames);
router.get('/users/:id', adminAuth, controller.admin.getUser);
router.get('/users/:id/reset', adminAuth, controller.admin.getUserReset);
router.post('/users/:id/reset', adminAuth, controller.admin.resetUser);

router.post('/users/:id/futuretasks', adminAuth, controller.admin.appendFutureTasks);
router.put('/users/:id/futuretasks', adminAuth, controller.admin.replaceFutureTasks);
router.post('/users/:id/futuretasks/activate', adminAuth, controller.admin.activateFutureTask);
router.put('/users/:id/jewels', adminAuth, controller.admin.setJewels);

router.get('/chat/credential', adminAuth, controller.admin.getChatCredential);

router.get('/tasks', adminAuth, controller.admin.getTaskCatalog);
router.get('/jeweltypes', adminAuth, controller.admingifts.getJewelTypes);

router.get('/gifts', adminAuth, controller.admingifts.getGifts);
router.post('/gifts/image', adminAuth, express.raw({ type: 'image/*', limit: '5mb' }), controller.admingifts.uploadGiftImage);
router.post('/gifts', adminAuth, controller.admingifts.createGift);
// Before /gifts/:id, which would take "order" as an id.
router.put('/gifts/order', adminAuth, controller.admingifts.reorderGifts);
router.put('/gifts/:id', adminAuth, controller.admingifts.updateGift);
router.put('/gifts/:id/enabled', adminAuth, controller.admingifts.setGiftEnabled);
router.put('/gifts/:id/status', adminAuth, controller.admingifts.setGiftStatus);
router.get('/gifts/:id/testers', adminAuth, controller.admingifts.getTesters);
router.put('/gifts/:id/testers', adminAuth, controller.admingifts.setTesters);
router.post('/gifts/:id/testRedeem', adminAuth, controller.admingifts.testRedeem);
router.get('/aiModels', adminAuth, controller.adminai.getAiModels);

router.get('/users/:id/aiCredits', adminAuth, controller.adminai.getUserAiCredits);
router.post('/users/:id/aiCredits', adminAuth, controller.adminai.grantAiCredits);

router.get('/deletionRequests', adminAuth, controller.admindeletions.listDeletionRequests);
router.post('/deletionRequests/:id/process', adminAuth, controller.admindeletions.processDeletionRequest);
router.post('/deletionRequests/:id/reject', adminAuth, controller.admindeletions.rejectDeletionRequest);



module.exports = router;
