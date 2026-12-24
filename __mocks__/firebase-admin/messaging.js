'use strict';

// See __mocks__/firebase-admin/app.js. Tests reach the shared send() mock through
// `require('firebase-admin/messaging').getMessaging().send`.

const send = jest.fn().mockResolvedValue('projects/mock/messages/1');
const messaging = { send };
const getMessaging = jest.fn(() => messaging);

module.exports = { getMessaging };
