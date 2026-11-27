'use strict';

jest.mock('../utils/mongooseAdmin', () => ({
  removeUser: jest.fn().mockResolvedValue({ jid: 'x', message: 'ok' }),
  kickUser: jest.fn().mockResolvedValue(1),
  getUserOverview: jest.fn().mockResolvedValue({ jid: 'x', exists: true, contacts: [], rooms: [], messages: [], sessions: [], vcard: null, errors: [] })
}));

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { createAdmin, createTestUser, createScores, createJewels } = require('./helpers/fixtures');
const { mintAdminToken } = require('./helpers/auth');
const mongooseAdmin = require('../utils/mongooseAdmin');

async function authedAdmin() {
  const admin = await createAdmin();
  return { admin, token: mintAdminToken(admin.id) };
}

async function seedPlayedUser(user) {
  await createScores(user.id, { level: 7, points: 300, total_points: 900 });
  await createJewels(user.id, { 1: 9999, 2: 40 });
  await knex('wallet').insert({ user_id: user.id, money: 125.5 });
  await knex('pointlog').insert({ user_id: user.id, count: 1, logtext: 't' });
  await knex('futuretasks').insert({ user_id: user.id, tasks: JSON.stringify([{ task_id: 1, is_bomb: false }]) });
}

describe('admin full reset', () => {
  beforeEach(async () => {
    mongooseAdmin.removeUser.mockClear();
    mongooseAdmin.kickUser.mockClear();
    // Tables are truncated before each test, so this keeps id 1 (Team JewelChat) off test users.
    await createTestUser({ id: 1, phone: 910000000000, name: 'Team JewelChat' });
  });

  test('GET /admin/users/:id/reset shows game counts, chat data and the initial state', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000001, name: 'Played' });
    await seedPlayedUser(user);

    const res = await request().get(`/admin/users/${user.id}/reset`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.profile.name).toBe('Played');
    expect(res.body.profile.scode).toBeUndefined();
    expect(res.body.game.counts).toMatchObject({ jewels: 2, pointlog: 1, futuretasks: 1, wallet: 1 });
    expect(res.body.game.wallet).toEqual({ money: 125.5 });
    expect(res.body.chat.exists).toBe(true);
    expect(res.body.initial.jewels.find(j => j.jeweltype_id === 1).count).toBe(500);
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });

  test('POST wipes chat and game data and reseeds the starting state', async () => {
    const { admin, token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000002, name: 'Played', scode: 'keep-me', reference: 919555000099 });
    const other = await createTestUser({ phone: 919555000003 });
    await seedPlayedUser(user);
    await seedPlayedUser(other);

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ error: false, userId: user.id, signedOut: false, sessionsKicked: 1 });
    expect(mongooseAdmin.removeUser).toHaveBeenCalledWith(user.id);
    expect(mongooseAdmin.kickUser).toHaveBeenCalledWith(user.id, expect.any(String));

    const row = await knex('jcusers').where({ id: user.id }).first();
    expect(row).toMatchObject({ phone: 919555000002, name: 'defaultJCUname', status: 'Keep collecting...', reference: null, scode: 'keep-me' });
    expect(await knex('scores').where({ user_id: user.id }).first()).toMatchObject({ level: 1, points: 5, total_points: 5 });
    expect(Number((await knex('wallet').where({ user_id: user.id }).first()).money)).toBe(0);
    const jewels = await knex('jewels').where({ user_id: user.id });
    expect(jewels).toHaveLength(18);
    expect(jewels.find(j => j.jeweltype_id === 1).count).toBe(500);
    expect(await knex('taskusers').where({ user_id: user.id })).toHaveLength(5);
    expect(await knex('factoryuser').where({ user_id: user.id })).toHaveLength(10);
    expect(await knex('pointlog').where({ user_id: user.id })).toHaveLength(0);
    expect(await knex('futuretasks').where({ user_id: user.id })).toHaveLength(0);

    // Someone else's data is untouched.
    expect((await knex('scores').where({ user_id: other.id }).first()).level).toBe(7);

    const log = await knex('adminlogs').where({ action: 'user_reset' }).first();
    expect(log).toMatchObject({ admin_id: admin.id, target_user_id: user.id });
  });

  test('signOut rotates the refresh secret', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000004, scode: 'old-secret', vcode: '888888' });
    await seedPlayedUser(user);

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id, signOut: true });

    expect(res.status).toBe(200);
    const row = await knex('jcusers').where({ id: user.id }).first();
    expect(row.scode).not.toBe('old-secret');
    expect(row.scode).toMatch(/^[0-9a-f]{32}$/);
    expect(row.vcode).toBeNull();
  });

  test('a MongooseIM failure aborts with nothing changed', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000005, name: 'Played' });
    await seedPlayedUser(user);
    mongooseAdmin.removeUser.mockRejectedValueOnce(new Error('MongooseIM admin API HTTP 503'));

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id });

    expect(res.status).toBe(502);
    expect((await knex('jcusers').where({ id: user.id }).first()).name).toBe('Played');
    expect((await knex('scores').where({ user_id: user.id }).first()).level).toBe(7);
    expect(await knex('adminlogs').where({ action: 'user_reset' })).toHaveLength(0);
  });

  test('requires confirm to match the user id', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000006 });

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id + 1 });

    expect(res.status).toBe(400);
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });

  test('refuses to reset Team JewelChat', async () => {
    const { token } = await authedAdmin();

    const res = await request().post('/admin/users/1/reset')
      .set('Authorization', `Bearer ${token}`).send({ confirm: 1 });

    expect(res.status).toBe(403);
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });

  test('clears market listings on either side but leaves other users\' listings', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000007 });
    const other = await createTestUser({ phone: 919555000008 });
    await knex('market').insert([
      { seller_user_id: user.id, jeweltype_id: 1, count: 5 },
      { seller_user_id: other.id, jeweltype_id: 1, count: 2, buyer_user_id: user.id },
      { seller_user_id: other.id, jeweltype_id: 1, count: 3 }
    ]);

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id });

    expect(res.status).toBe(200);
    const left = await knex('market');
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ seller_user_id: other.id, buyer_user_id: null, count: 3 });
  });

  test('a failed session kick still reports success, with the kick error', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000009, name: 'Played' });
    mongooseAdmin.kickUser.mockRejectedValueOnce(new Error('MongooseIM admin API unreachable'));

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sessionsKicked: 0, kickError: 'MongooseIM admin API unreachable' });
    expect((await knex('jcusers').where({ id: user.id }).first()).name).toBe('defaultJCUname');
  });

  test('GET still answers when MongooseIM is unreachable, with the chat error', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000011 });
    mongooseAdmin.getUserOverview.mockRejectedValueOnce(new Error('no running instances'));

    const res = await request().get(`/admin/users/${user.id}/reset`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.chat).toEqual({ error: 'no running instances' });
    expect(res.body.protected).toBe(false);
  });

  test('404 for an unknown user, 400 for a bad id', async () => {
    const { token } = await authedAdmin();
    const auth = ['Authorization', `Bearer ${token}`];

    expect((await request().get('/admin/users/999999/reset').set(...auth)).status).toBe(404);
    expect((await request().post('/admin/users/999999/reset').set(...auth).send({ confirm: 999999 })).status).toBe(404);
    expect((await request().get('/admin/users/abc/reset').set(...auth)).status).toBe(400);
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });

  test('rejects a non-boolean signOut', async () => {
    const { token } = await authedAdmin();
    const user = await createTestUser({ phone: 919555000012 });

    const res = await request().post(`/admin/users/${user.id}/reset`)
      .set('Authorization', `Bearer ${token}`).send({ confirm: user.id, signOut: 'yes' });

    expect(res.status).toBe(400);
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });

  test('needs an admin token', async () => {
    const res = await request().post('/admin/users/5/reset').send({ confirm: 5 });
    expect(res.status).toBe(401);
  });
});

describe('POST /mongooseim/remove_user (MongooseIM HTTP-auth callback)', () => {
  test.each([
    ['without a Content-Type', 'text/plain'],
    ['as a form', 'application/x-www-form-urlencoded']
  ])('accepts the user %s', async (_, type) => {
    const user = await createTestUser({ phone: 919555000010 });
    const res = await request().post('/mongooseim/remove_user')
      .set('Content-Type', type).send(`user=${user.id}&server=jewelchat.net&pass=`);
    expect(res.status).toBe(204);
  });

  test('also takes the user from the query string', async () => {
    const user = await createTestUser({ phone: 919555000013 });
    const res = await request().post(`/mongooseim/remove_user?user=${user.id}&server=jewelchat.net`);
    expect(res.status).toBe(204);
    expect(res.headers['content-length']).toBe('0');
  });

  test('404 for an unknown user, 400 with no user', async () => {
    expect((await request().post('/mongooseim/remove_user').type('form').send('user=999999&server=jewelchat.net')).status).toBe(404);
    expect((await request().post('/mongooseim/remove_user').type('form').send('server=jewelchat.net')).status).toBe(400);
  });
});
