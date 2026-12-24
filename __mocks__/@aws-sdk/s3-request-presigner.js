'use strict';

// Jest applies this to every test file for require('@aws-sdk/s3-request-presigner').
// getSignedUrl(client, command, { expiresIn }) is called with the real Command classes;
// test/helpers/s3.js matches those calls.

const getSignedUrl = jest.fn(() => Promise.resolve('https://mock-s3-url.test/signed'));

module.exports = { getSignedUrl };
