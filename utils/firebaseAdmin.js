'use strict';

let { initializeApp, cert, getApps, getApp } = require('firebase-admin/app');

// Lazy, not eager: this module is required unconditionally by utils/appCheck.js (and thus
// by routes/index.js at boot), but cert() throws synchronously if the Firebase
// service-account env vars aren't set - which they currently aren't in this repo's
// .env. Initializing eagerly here would crash the whole server on startup regardless of
// whether App Check is even enabled. Deferring it means it only runs the first time a
// request actually reaches the enabled middleware.
//
// Returns the default firebase-admin App; pass it to getMessaging() / getAppCheck().
module.exports = function getFirebaseApp() {

  if (!getApps().length) {
    return initializeApp({
      credential: cert({
        projectId: process.env.project_id,
        privateKey: process.env.private_key && process.env.private_key.replace(/\\n/g, '\n'),
        clientEmail: process.env.client_email
      })
    });
  }

  return getApp();

};
