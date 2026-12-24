'use strict';

// Matchers for the S3 mocks (__mocks__/@aws-sdk/client-s3.js, s3-request-presigner.js).

const { GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { __mocks: s3Mocks } = require('@aws-sdk/client-s3');
const { s3 } = require('../../utils/s3');

// A command of class Command whose input contains `input`.
function commandWith(Command, input) {
  const inputMatcher = expect.objectContaining(input);
  return {
    asymmetricMatch: command => command instanceof Command && inputMatcher.asymmetricMatch(command.input),
    toString: () => `${Command.name}`,
    toAsymmetricMatcher: () => `${Command.name}(${JSON.stringify(input)})`
  };
}

// The arguments of a getSignedUrl call that signs `Command` with utils/s3's client.
function signedWith(Command, input, expiresIn) {
  return [s3, commandWith(Command, input), { expiresIn }];
}

module.exports = { s3Mocks, getSignedUrl, signedWith, GetObjectCommand, PutObjectCommand };
