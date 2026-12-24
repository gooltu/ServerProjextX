'use strict';

const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const { mintAccessToken } = require('./helpers/auth');

// GHSA-4jv9-3563-23j3: an object or array where a handler expects an id/phone must not reach a
// knex where() clause. utils/requireScalar.js turns it into a 400 at the route.
describe('requireScalar route guard', () => {

  test('downloadContact_Phone rejects an object phone with 400', async () => {
    const user = await createTestUser();
    const res = await request().post('/downloadContact_Phone')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`)
      .send({ phone: { phone: 1 } });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: true, message: 'Invalid phone' });
  });

  test('downloadContact rejects an array id with 400', async () => {
    const user = await createTestUser();
    const res = await request().post('/downloadContact')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`)
      .send({ id: [user.id] });

    expect(res.status).toBe(400);
  });

  test('downloadContact still accepts a scalar id', async () => {
    const user = await createTestUser({ name: 'Scalar' });
    const res = await request().post('/downloadContact')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`)
      .send({ id: user.id });

    expect(res.status).toBe(200);
    expect(res.body.contact.id).toBe(user.id);
  });

  test('unauthenticated resendVcode rejects an object userId with 400', async () => {
    const res = await request().post('/resendVcode').send({ userId: { id: 1 } });
    expect(res.status).toBe(400);
  });

  test('mongooseim user_exists rejects a bracketed query object with 400', async () => {
    const res = await request().get('/mongooseim/user_exists?user[id]=1&server=localhost');
    expect(res.status).toBe(400);
  });
});
