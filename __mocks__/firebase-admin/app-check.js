'use strict';

// See __mocks__/firebase-admin/app.js. Tests reach the shared verifyToken() mock through
// `require('firebase-admin/app-check').getAppCheck().verifyToken`.

const verifyToken = jest.fn().mockResolvedValue({ appId: 'mock-app-id' });
const appCheck = { verifyToken };
const getAppCheck = jest.fn(() => appCheck);

module.exports = { getAppCheck };
