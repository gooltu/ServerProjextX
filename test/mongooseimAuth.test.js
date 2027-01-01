'use strict';

const jwt = require('jsonwebtoken');
const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const config = require('../utils/config');

// MongooseIM's HTTP auth callbacks. get_password is gone: it handed the chat password,
// which is also the refresh token, to anyone who asked. Logins use SASL PLAIN, which
// only needs check_password.
describe('MongooseIM HTTP auth', () => {

  test('get_password no longer exists', async () => {
    const user = await createTestUser({ scode: '123456' });
    const res = await request().get(`/mongooseim/get_password?user=${user.id}&server=localhost`);

    expect(res.status).toBe(404);
    expect(res.text).not.toContain(jwt.sign({ id: user.id, scode: '123456' }, config.secret, { noTimestamp: true }));
  });

  test('check_password accepts the right chat password and refuses a wrong one', async () => {
    const user = await createTestUser({ scode: '123456' });
    const pass = jwt.sign({ id: user.id, scode: '123456' }, config.secret, { noTimestamp: true });

    const ok = await request().get('/mongooseim/check_password')
      .query({ user: user.id, server: 'localhost', pass });
    expect(ok.text).toBe('true');

    const bad = await request().get('/mongooseim/check_password')
      .query({ user: user.id, server: 'localhost', pass: 'nope' });
    expect(bad.text).toBe('false');
  });
});
