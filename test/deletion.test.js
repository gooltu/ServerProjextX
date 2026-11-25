'use strict';

jest.mock('../utils/mongooseAdmin', () => ({ removeUser: jest.fn().mockResolvedValue({ jid: 'x', message: 'ok' }) }));

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { createAdmin, createTestUser, createScores, createJewels } = require('./helpers/fixtures');
const { mintAdminToken } = require('./helpers/auth');
const mongooseAdmin = require('../utils/mongooseAdmin');
const processDeletion = require('../utils/processDeletion');

async function seedUserData(user) {
  await createScores(user.id);
  await createJewels(user.id, { 1: 3 });
  await knex('wallet').insert({ user_id: user.id });
  await knex('pointlog').insert({ user_id: user.id, count: 1, logtext: 't' });
  await knex('invite').insert({ user_id: user.id, invitee: 919111111111 });
}

describe('legal pages', () => {
  test.each(['/privacy', '/terms', '/account/delete', '/legal.css'])('%s is public', async (path) => {
    const res = await request().get(path);
    expect(res.status).toBe(200);
  });

  test('prefills and escapes ?phone', async () => {
    const res = await request().get('/account/delete?phone=%22%3E%3Cscript%3E');
    expect(res.text).not.toContain('"><script>');
  });
});

describe('POST /account/delete (web request form)', () => {
  test('stores a normalized pending request', async () => {
    const res = await request().post('/account/delete').type('form').send({ phone: '+91 98765 43210', reason: 'bye' });
    expect(res.status).toBe(200);
    const rows = await knex('deletion_requests');
    expect(rows).toHaveLength(1);
    expect(String(rows[0].phone)).toBe('919876543210');
    expect(rows[0].status).toBe('pending');
    expect(rows[0].reason).toBe('bye');
  });

  test('rejects an invalid number', async () => {
    const res = await request().post('/account/delete').type('form').send({ phone: '123' });
    expect(res.status).toBe(400);
    expect(await knex('deletion_requests')).toHaveLength(0);
  });
});

describe('processDeletion', () => {
  beforeEach(() => mongooseAdmin.removeUser.mockClear());

  test('removes all of the user\'s rows, leaves other users intact', async () => {
    const victim = await createTestUser({ phone: 919222222222 });
    const other = await createTestUser({ phone: 919333333333, reference: 919222222222 });
    await seedUserData(victim);
    await seedUserData(other);
    await knex('invite').insert({ user_id: other.id, invitee: 919222222222 });
    const [requestId] = await knex('deletion_requests').insert({ phone: 919222222222 });

    const result = await processDeletion(requestId);

    expect(result).toEqual({ status: 'done', userId: victim.id });
    expect(mongooseAdmin.removeUser).toHaveBeenCalledWith(victim.id);
    expect(await knex('jcusers').where({ id: victim.id }).first()).toBeUndefined();
    for (const table of ['scores', 'jewels', 'wallet', 'pointlog', 'invite']) {
      expect(await knex(table).where({ user_id: victim.id })).toHaveLength(0);
    }
    expect(await knex('invite').where({ invitee: 919222222222 })).toHaveLength(0);
    expect((await knex('jcusers').where({ id: other.id }).first()).reference).toBeNull();
    expect(await knex('scores').where({ user_id: other.id })).toHaveLength(1);
    expect((await knex('deletion_requests').where({ id: requestId }).first()).status).toBe('done');
  });

  test('a MongooseIM failure aborts with nothing deleted', async () => {
    const victim = await createTestUser({ phone: 919444444444 });
    await seedUserData(victim);
    const [requestId] = await knex('deletion_requests').insert({ phone: 919444444444 });
    mongooseAdmin.removeUser.mockRejectedValueOnce(new Error('MongooseIM admin API HTTP 503'));

    await expect(processDeletion(requestId)).rejects.toThrow('503');

    expect(await knex('jcusers').where({ id: victim.id }).first()).toBeDefined();
    expect(await knex('scores').where({ user_id: victim.id })).toHaveLength(1);
    expect((await knex('deletion_requests').where({ id: requestId }).first()).status).toBe('pending');
  });

  test('a request for a number with no account is marked done', async () => {
    const [requestId] = await knex('deletion_requests').insert({ phone: 919555555555 });
    expect(await processDeletion(requestId)).toEqual({ status: 'done', userId: null });
    expect(mongooseAdmin.removeUser).not.toHaveBeenCalled();
  });
});

describe('admin deletion routes', () => {
  test('require an admin token', async () => {
    expect((await request().get('/admin/deletionRequests')).status).toBe(401);
    expect((await request().post('/admin/deletionRequests/1/process')).status).toBe(401);
  });

  test('list + process, with an audit log that survives the user row', async () => {
    const admin = await createAdmin();
    const token = mintAdminToken(admin.id);
    const victim = await createTestUser({ phone: 919666666666 });
    await knex('adminlogs').insert({ admin_id: admin.id, action: 'viewed', target_user_id: victim.id });
    const [requestId] = await knex('deletion_requests').insert({ phone: 919666666666 });

    const list = await request().get('/admin/deletionRequests').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.requests[0].account.id).toBe(victim.id);

    const res = await request().post(`/admin/deletionRequests/${requestId}/process`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(victim.id);

    const logs = await knex('adminlogs').orderBy('id');
    expect(logs[0].target_user_id).toBeNull();
    expect(logs.map(l => l.action)).toContain('account_deleted');

    const again = await request().post(`/admin/deletionRequests/${requestId}/process`).set('Authorization', `Bearer ${token}`);
    expect(again.status).toBe(409);
  });
});
