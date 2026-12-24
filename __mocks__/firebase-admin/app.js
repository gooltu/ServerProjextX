'use strict';

// Jest auto-applies the files in __mocks__/firebase-admin/ to every test file for the
// modular subpath imports (`require('firebase-admin/app')`, `/messaging`, `/app-check`) -
// no jest.mock() call needed. Together they cover utils/firebaseAdmin.js's lazy init,
// utils/appCheck.js's verifyToken() and controllers/mongooseim.js's FCM send(), without
// real Firebase credentials or a network call. Each test file gets fresh instances.

const apps = [];

const cert = jest.fn(serviceAccount => ({ __mockCredential: true, serviceAccount }));
const initializeApp = jest.fn(options => {
  const app = { name: '[DEFAULT]', options };
  apps.push(app);
  return app;
});
const getApps = jest.fn(() => apps.slice());
const getApp = jest.fn(() => {
  if (!apps.length) throw new Error('The default Firebase app does not exist.');
  return apps[0];
});

module.exports = { initializeApp, cert, getApps, getApp };
