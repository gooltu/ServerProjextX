'use strict';

// Jest applies this to every test file for require('@aws-sdk/client-s3'), so no test reaches
// S3. The Command classes are the real ones; only the client is fake. Its send() hands the
// command's input to the jest.fn named after the operation, which returns a promise:
// headObject answers every key with a 1 KB object unless a test says otherwise.
// test/s3.test.js unmocks this to check the real SDK.

const actual = jest.requireActual('@aws-sdk/client-s3');

const headObject = jest.fn(() => Promise.resolve({ ContentLength: 1024 }));
const putObject = jest.fn(() => Promise.resolve({}));

const handlers = new Map([
  [actual.HeadObjectCommand, headObject],
  [actual.PutObjectCommand, putObject]
]);

class S3Client {
  constructor(config) {
    this.config = config;
  }

  send(command) {
    const handler = handlers.get(command.constructor);
    if (!handler) return Promise.reject(new Error(`S3 mock: no handler for ${command.constructor.name}`));
    return handler(command.input);
  }
}

module.exports = {
  ...actual,
  S3Client,
  __mocks: { headObject, putObject }
};
