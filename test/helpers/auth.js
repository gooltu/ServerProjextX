'use strict';

const jwt = require('jsonwebtoken');
const config = require('../../utils/config');

// Matches the access token issued by controllers/registration.js's getAccessToken. The user
// JwtStrategy (app.js) requires the 'access' audience; verifyPayload does no DB lookup.
function mintAccessToken(userId) {
  return jwt.sign({ id: userId }, config.secret, { audience: 'access' });
}

// Matches the chat password issued by controllers/mongooseim.js (same shape as a refresh token).
function mintChatPassword(userId, scode) {
  return jwt.sign({ id: userId, scode }, config.secret, { noTimestamp: true });
}

// Matches the code issued by controllers/game.js's getJewels.
function mintJewelCode(userId, overrides = {}) {
  return jwt.sign(
    { id: userId, ts: Date.now(), nonce: 'test-nonce', ...overrides },
    config.secret,
    { noTimestamp: true, audience: 'jewel-code' }
  );
}

// Matches the refresh token shape issued by controllers/registration.js's verifyCode.
function mintRefreshToken(userId, scode) {
  return jwt.sign({ id: userId, scode }, config.secret, { noTimestamp: true });
}

// Matches the admin token shape issued by controllers/admin.js's login.
function mintAdminToken(adminId, options = {}) {
  return jwt.sign({ id: adminId }, config.adminSecret, { audience: 'admin', expiresIn: '8h', ...options });
}

module.exports = { mintAccessToken, mintRefreshToken, mintChatPassword, mintJewelCode, mintAdminToken };
