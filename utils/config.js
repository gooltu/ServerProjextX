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

// Google Play Billing (utils/googlePlay.js, utils/playPurchases.js). The service account
// falls back to the Firebase one, which then needs access granted in Play Console
// (View financial data + Manage orders). Unset package name or credentials = /iap/google/verify
// answers 503. PLAY_RTDN_SECRET is the path segment of the Pub/Sub push endpoint
// (/play/rtdn/<secret>); no production fallback, so unset means that route 404s.
config.playPackageName = process.env.PLAY_PACKAGE_NAME || null;
config.playClientEmail = process.env.PLAY_SA_CLIENT_EMAIL || process.env.client_email || null;
config.playPrivateKey = process.env.PLAY_SA_PRIVATE_KEY || process.env.private_key || null;
config.playRtdnSecret = process.env.PLAY_RTDN_SECRET || (config.env === 'production' ? null : 'dev-rtdn-secret');

// 2factor.in SMS API key (utils/twoFactorSms.js): OTP resends and contact-invite SMS. The key
// goes in the request URL path, so never log those URLs. Unset = SMS sends are skipped
// with a warning.
config.twoFactorApiKey = process.env.TWOFACTOR_API_KEY || null;

// Jewel AI (utils/aiGateway.js, CLAUDE.md "Jewel AI"). The gateway keys never leave the server.
// AI_ENABLED must be "true" for /ai/* to answer (503 otherwise). Keys are per tier, so a cap or
// leak on one can't drain the others. AI_USER_HASH_SECRET makes the anonymous `user` value sent
// to the gateway; without it in production, /ai/* is unavailable rather than sending raw ids.
config.aiEnabled = process.env.AI_ENABLED === 'true';
config.aiGateway = process.env.AI_GATEWAY || 'rapidrouter';
config.aiGatewayBaseUrl = (process.env.AI_GATEWAY_BASE_URL || 'https://rapidrouter.ai/api/v1').replace(/\/+$/, '');
config.aiKeyChatFast = process.env.AI_KEY_CHAT_FAST || null;
config.aiKeyChatSmart = process.env.AI_KEY_CHAT_SMART || null;
config.aiUserHashSecret = process.env.AI_USER_HASH_SECRET || (config.env === 'production' ? null : 'dev-ai-user-hash');
config.aiMaxInflight = parseInt(process.env.AI_MAX_INFLIGHT || '16', 10);
// Fair use: answers a player may start in any 24 hours (refunded ones don't count). 0 = no cap.
config.aiDailyLimit = parseInt(process.env.AI_DAILY_LIMIT || '100', 10);
config.aiDisabledModels = process.env.AI_DISABLED_MODELS || '';
config.aiInrPerUsd = Number(process.env.AI_INR_PER_USD || '120');
config.aiLowBalanceInr = process.env.AI_LOW_BALANCE_INR ? Number(process.env.AI_LOW_BALANCE_INR) : null;
