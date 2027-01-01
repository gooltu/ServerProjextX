var express = require('express');
var router = express.Router();
var controller = require('../controllers');
var requireScalar = require('../utils/requireScalar');





/* GET home page. */
router.get('/',  function(req, res, next) {
  	return res.json({ message : 'hello:mongooseim' });
});


router.get('/check_password', requireScalar('user'), controller.mongooseim.check_password);
router.get('/user_exists', requireScalar('user'), controller.mongooseim.user_exists);
// No get_password: it returned the chat password, which is also the refresh token, to any
// caller. Logins use SASL PLAIN, so MongooseIM only needs check_password.
// MongooseIM posts the url-encoded user/server/pass without a form Content-Type, so the
// app-level urlencoded parser skips it. Take it raw; the controller parses it.
router.post('/remove_user', express.text({ type: () => true }), requireScalar('user'), controller.mongooseim.remove_user);
// The secret segment keeps this (otherwise unauthenticated, publicly routed via the ALB)
// endpoint from being callable by anyone who learns a device token. MongooseIM's
// mongoose_push pool path_prefix carries the same secret - see ChatServerConf.
router.post('/pushnotification/:pushSecret/v3/notification/:deviceid', controller.mongooseim.pushnotificationv3);



module.exports = router;