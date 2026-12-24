'use strict';

// Jest applies this to every test file for require('@aws-sdk/client-cognito-identity')
// (controllers/registration.js's awsToken). Real Command classes, fake client: send() hands
// the input to __mocks.getOpenIdTokenForDeveloperIdentity, which answers like the real
// SDK v3, $metadata included.

const actual = jest.requireActual('@aws-sdk/client-cognito-identity');

const getOpenIdTokenForDeveloperIdentity = jest.fn(() => Promise.resolve({
  $metadata: { httpStatusCode: 200, requestId: 'mock-request-id' },
  IdentityId: 'mock-identity-id',
  Token: 'mock-token'
}));

const clients = [];

class CognitoIdentityClient {
  constructor(config) {
    this.config = config;
    clients.push(this);
  }

  send(command) {
    if (!(command instanceof actual.GetOpenIdTokenForDeveloperIdentityCommand))
      return Promise.reject(new Error(`Cognito mock: no handler for ${command.constructor.name}`));
    return getOpenIdTokenForDeveloperIdentity(command.input);
  }
}

module.exports = {
  ...actual,
  CognitoIdentityClient,
  __mocks: { getOpenIdTokenForDeveloperIdentity, clients }
};
