'use strict';

const jwt = require('jsonwebtoken');
const config = require('../utils/config');
const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const { mintAccessToken, mintRefreshToken, mintChatPassword, mintJewelCode } = require('./helpers/auth');

// Every user token is signed with config.secret. Only access tokens (audience 'access') may pass
// passport.authenticate('jwt'); the others are long-lived and must not work as API logins.
describe('user JWT strategy accepts only access tokens', () => {
  function getTasks(token) {
    return request().post('/getTasks').set('Authorization', `Bearer ${token}`).send({});
  }

  test('an access token is accepted', async () => {
    const user = await createTestUser({ active: true, scode: 'abc123' });
    const res = await getTasks(mintAccessToken(user.id));
    expect(res.status).not.toBe(401);
  });

  test('an access token from getAccessToken is accepted', async () => {
    const user = await createTestUser({ active: true, scode: 'abc123' });
    const issued = await request().post('/getAccessToken')
      .send({ refreshToken: mintRefreshToken(user.id, 'abc123') });
    expect(issued.body.accessToken).toBeTruthy();

    const res = await getTasks(issued.body.accessToken);
    expect(res.status).not.toBe(401);
  });

  test('a refresh token gets 401', async () => {
    const user = await createTestUser({ active: true, scode: 'abc123' });
    const res = await getTasks(mintRefreshToken(user.id, 'abc123'));
    expect(res.status).toBe(401);
  });

  test('a chat password gets 401', async () => {
    const user = await createTestUser({ active: true, scode: 'abc123' });
    const res = await getTasks(mintChatPassword(user.id, 'abc123'));
    expect(res.status).toBe(401);
  });

  test('a jewel code gets 401', async () => {
    const user = await createTestUser({ active: true });
    const res = await getTasks(mintJewelCode(user.id));
    expect(res.status).toBe(401);
  });

  test('a jewel code from /getJewels gets 401', async () => {
    const user = await createTestUser({ active: true });
    const jewels = await request().get('/getJewels').set('Authorization', `Bearer ${mintAccessToken(user.id)}`);
    expect(jewels.body.code).toBeTruthy();

    const res = await getTasks(jewels.body.code);
    expect(res.status).toBe(401);
  });

  test('an access token issued before audiences (none set) gets 401', async () => {
    const user = await createTestUser({ active: true });
    const res = await getTasks(jwt.sign({ id: user.id }, config.secret, { expiresIn: 1800 }));
    expect(res.status).toBe(401);
  });
});
