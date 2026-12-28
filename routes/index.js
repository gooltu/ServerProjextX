var express = require('express');
var router = express.Router();

var passport = require('passport');

var passportUtils = require('../utils/passport');
var requireAppCheck = require('../utils/appCheck');
var requireScalar = require('../utils/requireScalar');

var controller = require('../controllers');
var rateLimit = require('express-rate-limit').rateLimit;





/* GET home page. */
router.get('/', function (req, res, next) {
	return res.json({ message: 'helloworld:' + process.env.NODE_ENV });
});

router.get('/getGameServerTime', function (req, res, next) {
	let d = new Date();
	return res.json({ time: d.toUTCString() });
});


// Public legal pages + account-deletion request form (Google Play User Data policy).
var deletionRequestLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
router.get('/privacy', controller.legal.privacy);
router.get('/terms', controller.legal.terms);
router.get('/legal.css', function (req, res) { res.sendFile(require('path').join(__dirname, '..', 'public', 'legal.css')); });
router.get('/account/delete', controller.legal.deleteAccountForm);
router.post('/account/delete', deletionRequestLimiter, controller.legal.submitDeleteAccount);

router.post('/registerPhoneNumber', requireAppCheck, requireScalar('phone'), controller.registration.registerPhoneNumber);
router.post('/verifyCode', requireAppCheck, requireScalar('userId'), controller.registration.verifyCode);
router.post('/getAccessToken', requireAppCheck, controller.registration.getAccessToken);
router.post('/initialDetails', passport.authenticate('jwt', { session: false }), requireScalar('reference'), controller.registration.initialDetails);
router.post('/resendVcode', requireScalar('userId'), controller.registration.resendVcode);
router.post('/updatePushNotificationToken', passport.authenticate('jwt', { session: false }), controller.registration.updatePushNotificationToken);


router.post('/downloadContact', passport.authenticate('jwt', { session: false }), requireScalar('id'), controller.contacts.downloadContact);
router.post('/downloadContact_Phone', passport.authenticate('jwt', { session: false }), requireScalar('phone'), controller.contacts.downloadContact_Phone);
router.get('/getProfile', passport.authenticate('jwt', { session: false }), controller.contacts.getProfile);
router.post('/getUserProfile', passport.authenticate('jwt', { session: false }), requireScalar('user_id'), controller.contacts.getUserProfile);
router.post('/updateProfileStatus', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileStatus);
router.post('/updateProfileName', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileName);
router.post('/updateProfileAddress', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileAddress);
router.post('/updateProfileDOB', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileDOB);
router.post('/updateProfileGender', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileGender);
router.post('/updateProfileUPI', passport.authenticate('jwt', { session: false }), controller.contacts.updateProfileUPI);
router.post('/inviteUser', passport.authenticate('jwt', { session: false }), requireScalar('phone'), controller.contacts.inviteUser);
router.post('/getChildren', passport.authenticate('jwt', { session: false }), controller.contacts.getChildren);
router.get('/getLeaderboard', passport.authenticate('jwt', { session: false }), controller.contacts.getLeaderboard);
router.post('/listAllJIDs', passport.authenticate('jwt', { session: false }), controller.contacts.listAllJIDs);

router.post('/resetUser', passport.authenticate('jwt', { session: false }), requireScalar('userid'), controller.contacts.resetUser);

router.post('/getAllMarketItems', passport.authenticate('jwt', { session: false }), controller.market.getAllMarketItems);
router.post('/getMyMarketItems', passport.authenticate('jwt', { session: false }), controller.market.getMyMarketItems);
router.post('/listJewelInMarket', passport.authenticate('jwt', { session: false }), controller.market.listJewelInMarket);
router.post('/buyListedJewel', passport.authenticate('jwt', { session: false }), controller.market.buyListedJewel);

router.get('/getWallet', passport.authenticate('jwt', { session: false }), controller.wallet.getWallet);
router.get('/getWalletJewelPrices', passport.authenticate('jwt', { session: false }), controller.wallet.getWalletJewelPrices);
router.post('/redeemMoney', passport.authenticate('jwt', { session: false }), controller.wallet.redeemMoney);
router.post('/buyJewelsFromWallet', passport.authenticate('jwt', { session: false }), controller.wallet.buyJewelsFromWallet);
router.get('/getAllGiftsWon', passport.authenticate('jwt', { session: false }), controller.wallet.getAllGiftsWon);
router.get('/emptyJewelStore', passport.authenticate('jwt', { session: false }), controller.wallet.emptyJewelStore);
//router.post('/addMoney', passportUtils.isAuthenticated, jccookie.cookie , controller.wallet.addMoney);
router.get('/listAllGifts', passport.authenticate('jwt', { session: false }), controller.wallet.listAllGifts);
router.get('/listAllGiftsUser', passport.authenticate('jwt', { session: false }), controller.wallet.listAllGiftsUser);
router.get('/updateGiftStatus', passport.authenticate('jwt', { session: false }), controller.wallet.updateGiftStatus);

// Google Play Billing (controllers/iap.js). The RTDN webhook is called by Pub/Sub, authenticated
// by the secret path segment only.
router.get('/iap/products', passport.authenticate('jwt', { session: false }), controller.iap.getProducts);
router.get('/iap/purchases', passport.authenticate('jwt', { session: false }), controller.iap.getPurchaseHistory);
router.post('/iap/google/verify', passport.authenticate('jwt', { session: false }), controller.iap.verifyGooglePurchase);
router.post('/play/rtdn/:secret', controller.iap.rtdn);

// S3 presigned URL uploads/downloads
router.post('/getUploadUrl', passport.authenticate('jwt', { session: false }), controller.uploads.getUploadUrl);
router.post('/getDownloadUrl', passport.authenticate('jwt', { session: false }), controller.uploads.getDownloadUrl);
router.post('/getProfilePicUploadUrl', passport.authenticate('jwt', { session: false }), controller.uploads.getProfilePicUploadUrl);
router.post('/getProfilePicDownloadUrl', passport.authenticate('jwt', { session: false }), requireScalar('userId'), controller.uploads.getProfilePicDownloadUrl);
router.post('/deleteProfilePic', passport.authenticate('jwt', { session: false }), controller.uploads.deleteProfilePic);
// Unauthenticated - gifttasks.product_pic points here (see uploads.getGiftImage).
router.get('/giftimage/:name', controller.uploads.getGiftImage);


router.post('/getAchievements', passport.authenticate('jwt', { session: false }), controller.achievements.getAchievements);
router.post('/getUsersAchievement', passport.authenticate('jwt', { session: false }), controller.achievements.getUsersAchievement);
router.post('/redeemAchievement', passport.authenticate('jwt', { session: false }), requireScalar('id'), controller.achievements.redeemAchievement);

router.get('/getCurrentCycle', passport.authenticate('jwt', { session: false }), controller.tasksgift.getCurrentCycle);
router.post('/getGiftTasks', passport.authenticate('jwt', { session: false }), controller.tasksgift.getGiftTasks);
router.post('/getGiftTasksElements', passport.authenticate('jwt', { session: false }), requireScalar('gifttask_id'), controller.tasksgift.getGiftTasksElements);
router.post('/getGiftTaskLevel', passport.authenticate('jwt', { session: false }), requireScalar('gifttask_id'), controller.tasksgift.getGiftTaskLevel);
router.post('/redeemGiftTask', passport.authenticate('jwt', { session: false }), requireScalar('id', 'gifttask_id'), controller.tasksgift.redeemGiftTask);
// Game tab gifts (controllers/gifts.js): currency packs, story cards, AI credits.
router.get('/gifts/catalog', passport.authenticate('jwt', { session: false }), controller.gifts.getCatalog);
router.post('/gifts/redeem', passport.authenticate('jwt', { session: false }), controller.gifts.redeem);
router.post('/checkGiftTaskCompletion', passport.authenticate('jwt', { session: false }), requireScalar('id', 'gifttask_id'), controller.tasksgift.checkGiftTaskCompletion);


router.post('/getTasks', passport.authenticate('jwt', { session: false }), controller.tasksgame.getTasks);
router.post('/getTaskElements', passport.authenticate('jwt', { session: false }), requireScalar('task_id'), controller.tasksgame.getTaskElements)
router.post('/explodeBomb', passport.authenticate('jwt', { session: false }), requireScalar('id', 'task_id'), controller.tasksgame.explodeBomb)
router.post('/redeemTask', passport.authenticate('jwt', { session: false }), requireScalar('id', 'task_id'), controller.tasksgame.redeemTask);
router.post('/checkTaskCompletion', passport.authenticate('jwt', { session: false }), requireScalar('id', 'task_id'), controller.tasksgame.checkTaskCompletion);
router.get('/getNewTaskOnTaskCompletion', passport.authenticate('jwt', { session: false }), controller.tasksgame.getNewTaskOnTaskCompletion);


router.post('/pickJewel', passport.authenticate('jwt', { session: false }), requireScalar('jeweltype'), controller.game.pickJewel);
router.post('/bulkPickJewel', passport.authenticate('jwt', { session: false }), controller.game.bulkPickJewel);
router.post('/bulkPickJewelVerified', passport.authenticate('jwt', { session: false }), controller.game.bulkPickJewelVerified);
router.get('/getGameState', passport.authenticate('jwt', { session: false }), controller.game.getGameState);
router.get('/getJewels', passport.authenticate('jwt', { session: false }), controller.game.getJewels);
router.post('/checkJewelCode', passport.authenticate('jwt', { session: false }), controller.game.checkJewelCode);

router.get('/getFactories', passport.authenticate('jwt', { session: false }), controller.factory.getFactories);
router.post('/getUserFactory', passport.authenticate('jwt', { session: false }), controller.factory.getUserFactory);
router.post('/startFactory', passport.authenticate('jwt', { session: false }), requireScalar('factory_id'), controller.factory.startFactory);
router.post('/stopFactory', passport.authenticate('jwt', { session: false }), requireScalar('factory_id'), controller.factory.stopFactory);
router.post('/flushFactory', passport.authenticate('jwt', { session: false }), requireScalar('factory_id'), controller.factory.flushFactory);
router.post('/transferJewelsFromFactory', passport.authenticate('jwt', { session: false }), requireScalar('factory_id'), controller.factory.transferJewelsFromFactory);




const environment = process.env.NODE_ENV || 'development';

if (environment === 'development') {

	require('./test_enabler_routes')(router, controller);

}



module.exports = router;
