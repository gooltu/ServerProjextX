'use strict'



let config = module.exports;

config.env = process.env.NODE_ENV || 'development';

config.subc_name = process.env.NODE_ENV || '';

config.secret = process.env.JWT_SECRET || 'ilovescotchscotchyscotchscotch';

config.appCheckEnabled = process.env.APP_CHECK_ENABLED === 'true';

// Admin tokens use their own secret so a player token can never pass the admin strategy (and
// vice versa). No hardcoded fallback in production: unset means admin routes are disabled
// (503), not signed with a guessable key.
config.adminSecret = process.env.ADMIN_JWT_SECRET || (config.env === 'production' ? null : 'dev-only-admin-secret');

if (config.adminSecret && config.adminSecret === config.secret) {
	console.error('ADMIN_JWT_SECRET must differ from JWT_SECRET - admin routes disabled');
	config.adminSecret = null;
}

// The admin web app's origin, the only one allowed through CORS on /admin.
config.adminOrigin = process.env.ADMIN_ORIGIN || (config.env === 'production' ? null : 'http://localhost:8081');


// Shared secret embedded in MongooseIM's mongoose_push pool path_prefix
// (/mongooseim/pushnotification/<secret>/). No production fallback: unset means the push
// route 404s for every caller.
config.pushPathSecret = process.env.PUSH_PATH_SECRET || (config.env === 'production' ? null : 'dev-push-secret');

// MongooseIM admin GraphQL API (utils/mongooseAdmin.js), used to remove a user's chat-side
// data (MAM, roster, MUC Light, push subscriptions) when processing an account deletion.
// It listens on its own port (5551) that is NOT behind the ALB. In production there's no
// fixed URL: mongooseAdmin.js looks up the running instances of MIM_ADMIN_ASG_NAME and calls
// one by private IP. Setting MIM_ADMIN_URL skips that lookup.
config.mongooseAdminUrl = process.env.MIM_ADMIN_URL || (config.env === 'production' ? null : 'http://localhost:5551/api/graphql');
config.mongooseAdminAsgName = process.env.MIM_ADMIN_ASG_NAME || 'mongooseim-asg';
config.mongooseAdminPort = parseInt(process.env.MIM_ADMIN_PORT || '5551', 10);
config.mongooseAdminUser = process.env.MIM_ADMIN_USER || (config.env === 'production' ? null : 'admin');
config.mongooseAdminPassword = process.env.MIM_ADMIN_PASSWORD || (config.env === 'production' ? null : 'dev-admin-password');

// XMPP domain users are registered under (JIDs are <jcusers.id>@<domain>).
config.xmppDomain = process.env.XMPP_DOMAIN || 'jewelchat.net';
