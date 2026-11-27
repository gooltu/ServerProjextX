var express = require('express');
var router = express.Router();
var controller = require('../controllers');





/* GET home page. */
router.get('/',  function(req, res, next) {
		//console.log('OMG:::'+req.session.id);		
	console.log('Ohh');
  	return res.json({ message : 'hello:mongooseim' });
});


router.get('/check_password', controller.mongooseim.check_password);
router.get('/user_exists', controller.mongooseim.user_exists);
router.get('/get_password', controller.mongooseim.get_password);
// MongooseIM posts the url-encoded user/server/pass without a form Content-Type, so the
// app-level urlencoded parser skips it. Take it raw; the controller parses it.
router.post('/remove_user', express.text({ type: () => true }), controller.mongooseim.remove_user);
// The secret segment keeps this (otherwise unauthenticated, publicly routed via the ALB)
// endpoint from being callable by anyone who learns a device token. MongooseIM's
// mongoose_push pool path_prefix carries the same secret - see ChatServerConf.
router.post('/pushnotification/:pushSecret/v3/notification/:deviceid', controller.mongooseim.pushnotificationv3);



module.exports = router;