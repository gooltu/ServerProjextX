var express = require('express');
var router = express.Router();

var passport = require('passport');

var passportUtils = require('../utils/passport');
var requireAppCheck = require('../utils/appCheck');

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

router.post('/registerPhoneNumber', requireAppCheck, controller.registration.registerPhoneNumber);
router.post('/verifyCode', requireAppCheck, controller.registration.verifyCode);
router.post('/getAccessToken', requireAppCheck, controller.registration.getAccessToken);
router.post('/initialDetails', passport.authenticate('jwt'), controller.registration.initialDetails);
router.post('/resendVcode', controller.registration.resendVcode);
router.get('/awsToken', passport.authenticate('jwt'), controller.registration.awsToken);
router.post('/updatePushNotificationToken', passport.authenticate('jwt'), controller.registration.updatePushNotificationToken);


router.post('/downloadContact', passport.authenticate('jwt'), controller.contacts.downloadContact);
router.post('/downloadContact_Phone', passport.authenticate('jwt'), controller.contacts.downloadContact_Phone);
router.get('/getProfile', passport.authenticate('jwt'), controller.contacts.getProfile);
router.post('/getUserProfile', passport.authenticate('jwt'), controller.contacts.getUserProfile);
router.post('/updateProfileStatus', passport.authenticate('jwt'), controller.contacts.updateProfileStatus);
router.post('/updateProfileName', passport.authenticate('jwt'), controller.contacts.updateProfileName);
router.post('/updateProfileAddress', passport.authenticate('jwt'), controller.contacts.updateProfileAddress);
router.post('/updateProfileDOB', passport.authenticate('jwt'), controller.contacts.updateProfileDOB);
router.post('/updateProfileGender', passport.authenticate('jwt'), controller.contacts.updateProfileGender);
router.post('/updateProfileUPI', passport.authenticate('jwt'), controller.contacts.updateProfileUPI);
router.post('/inviteUser', passport.authenticate('jwt'), controller.contacts.inviteUser);
router.post('/getChildren', passport.authenticate('jwt'), controller.contacts.getChildren);
router.get('/getLeaderboard', passport.authenticate('jwt'), controller.contacts.getLeaderboard);
router.post('/listAllJIDs', passport.authenticate('jwt'), controller.contacts.listAllJIDs);

router.post('/resetUser', passport.authenticate('jwt'), controller.contacts.resetUser);

router.post('/getAllMarketItems', passport.authenticate('jwt'), controller.market.getAllMarketItems);
router.post('/getMyMarketItems', passport.authenticate('jwt'), controller.market.getMyMarketItems);
router.post('/listJewelInMarket', passport.authenticate('jwt'), controller.market.listJewelInMarket);
router.post('/buyListedJewel', passport.authenticate('jwt'), controller.market.buyListedJewel);

router.get('/getWallet', passport.authenticate('jwt'), controller.wallet.getWallet);
router.get('/getWalletJewelPrices', passport.authenticate('jwt'), controller.wallet.getWalletJewelPrices);
router.post('/redeemMoney', passport.authenticate('jwt'), controller.wallet.redeemMoney);
router.post('/buyJewelsFromWallet', passport.authenticate('jwt'), controller.wallet.buyJewelsFromWallet);
router.get('/getAllGiftsWon', passport.authenticate('jwt'), controller.wallet.getAllGiftsWon);
router.get('/emptyJewelStore', passport.authenticate('jwt'), controller.wallet.emptyJewelStore);
//router.post('/addMoney', passportUtils.isAuthenticated, jccookie.cookie , controller.wallet.addMoney);
router.get('/listAllGifts', passport.authenticate('jwt'), controller.wallet.listAllGifts);
router.get('/listAllGiftsUser', passport.authenticate('jwt'), controller.wallet.listAllGiftsUser);
router.get('/updateGiftStatus', passport.authenticate('jwt'), controller.wallet.updateGiftStatus);

// Google Play Billing (controllers/iap.js). The RTDN webhook is called by Pub/Sub, authenticated
// by the secret path segment only.
router.get('/iap/products', passport.authenticate('jwt'), controller.iap.getProducts);
router.get('/iap/purchases', passport.authenticate('jwt'), controller.iap.getPurchaseHistory);
router.post('/iap/google/verify', passport.authenticate('jwt'), controller.iap.verifyGooglePurchase);
router.post('/play/rtdn/:secret', controller.iap.rtdn);

// S3 presigned URL uploads/downloads
router.post('/getUploadUrl', passport.authenticate('jwt'), controller.uploads.getUploadUrl);
router.post('/getDownloadUrl', passport.authenticate('jwt'), controller.uploads.getDownloadUrl);
router.post('/getProfilePicUploadUrl', passport.authenticate('jwt'), controller.uploads.getProfilePicUploadUrl);
router.post('/getProfilePicDownloadUrl', passport.authenticate('jwt'), controller.uploads.getProfilePicDownloadUrl);
router.post('/deleteProfilePic', passport.authenticate('jwt'), controller.uploads.deleteProfilePic);
// Unauthenticated - gifttasks.product_pic points here (see uploads.getGiftImage).
router.get('/giftimage/:name', controller.uploads.getGiftImage);


router.post('/getAchievements', passport.authenticate('jwt'), controller.achievements.getAchievements);
router.post('/getUsersAchievement', passport.authenticate('jwt'), controller.achievements.getUsersAchievement);
router.post('/redeemAchievement', passport.authenticate('jwt'), controller.achievements.redeemAchievement);

router.get('/getCurrentCycle', passport.authenticate('jwt'), controller.tasksgift.getCurrentCycle);
router.post('/getGiftTasks', passport.authenticate('jwt'), controller.tasksgift.getGiftTasks);
router.post('/getGiftTasksElements', passport.authenticate('jwt'), controller.tasksgift.getGiftTasksElements);
router.post('/getGiftTaskLevel', passport.authenticate('jwt'), controller.tasksgift.getGiftTaskLevel);
router.post('/redeemGiftTask', passport.authenticate('jwt'), controller.tasksgift.redeemGiftTask);
router.post('/checkGiftTaskCompletion', passport.authenticate('jwt'), controller.tasksgift.checkGiftTaskCompletion);


router.post('/getTasks', passport.authenticate('jwt'), controller.tasksgame.getTasks);
router.post('/getTaskElements', passport.authenticate('jwt'), controller.tasksgame.getTaskElements)
router.post('/explodeBomb', passport.authenticate('jwt'), controller.tasksgame.explodeBomb)
router.post('/redeemTask', passport.authenticate('jwt'), controller.tasksgame.redeemTask);
router.post('/checkTaskCompletion', passport.authenticate('jwt'), controller.tasksgame.checkTaskCompletion);
router.get('/getNewTaskOnTaskCompletion', passport.authenticate('jwt'), controller.tasksgame.getNewTaskOnTaskCompletion);


router.post('/pickJewel', passport.authenticate('jwt'), controller.game.pickJewel);
router.post('/bulkPickJewel', passport.authenticate('jwt'), controller.game.bulkPickJewel);
router.post('/bulkPickJewelVerified', passport.authenticate('jwt'), controller.game.bulkPickJewelVerified);
router.get('/getGameState', passport.authenticate('jwt'), controller.game.getGameState);
router.get('/getJewels', passport.authenticate('jwt'), controller.game.getJewels);
router.post('/checkJewelCode', passport.authenticate('jwt'), controller.game.checkJewelCode);

router.get('/getFactories', passport.authenticate('jwt'), controller.factory.getFactories);
router.post('/getUserFactory', passport.authenticate('jwt'), controller.factory.getUserFactory);
router.post('/startFactory', passport.authenticate('jwt'), controller.factory.startFactory);
router.post('/stopFactory', passport.authenticate('jwt'), controller.factory.stopFactory);
router.post('/flushFactory', passport.authenticate('jwt'), controller.factory.flushFactory);
router.post('/transferJewelsFromFactory', passport.authenticate('jwt'), controller.factory.transferJewelsFromFactory);




const environment = process.env.NODE_ENV || 'development';

if (environment === 'development') {

	require('./test_enabler_routes')(router, controller);

}



module.exports = router;
