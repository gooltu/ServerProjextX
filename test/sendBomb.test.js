'use strict';

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { mintAccessToken } = require('./helpers/auth');
const { createTestUser, createScores, createTaskUserRow } = require('./helpers/fixtures');
const { BOMB_TASK_MIN, BOMB_TASK_MAX } = require('../utils/taskConstants');
const deleteUser = require('../utils/deleteUser');

async function player(bombs = 0) {
  const user = await createTestUser();
  await createScores(user.id);
  await knex('scores').where({ user_id: user.id }).update({ bombs });
  return user;
}

function send(from, target_user_id) {
  return request().post('/sendBomb').set('Authorization', `Bearer ${mintAccessToken(from.id)}`).send({ target_user_id });
}

async function bombs(userId) {
  return (await knex('scores').where({ user_id: userId }).first('bombs')).bombs;
}

beforeEach(async () => {
  // User 1 is Team JewelChat; keep it taken so test users never get id 1.
  await createTestUser({ id: 1 });
});

test('spends a bomb and plants a live bomb task on the target', async () => {
  const sender = await player(2);
  const target = await player();

  const res = await send(sender, target.id);

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ error: false, bombs: 1 });
  const task = await knex('taskusers').where({ user_id: target.id }).first();
  expect(task).toMatchObject({ is_bomb: 1, bomb_status: 0, done: 0, sent_by: sender.id });
  expect(task.task_id).toBeGreaterThanOrEqual(BOMB_TASK_MIN);
  expect(task.task_id).toBeLessThanOrEqual(BOMB_TASK_MAX);
  expect(new Date(task.completed_at + 'Z').getTime()).toBeGreaterThan(Date.now());

  const tasks = await request().post('/getTasks').set('Authorization', `Bearer ${mintAccessToken(target.id)}`);
  expect(tasks.body.tasks[0]).toMatchObject({ is_bomb: 1, sent_by: sender.id });
});

test('400 with no bombs, nothing planted', async () => {
  const sender = await player(0);
  const target = await player();
  const res = await send(sender, target.id);
  expect(res.status).toBe(400);
  expect(await knex('taskusers').where({ user_id: target.id }).count({ n: '*' }).first()).toEqual({ n: 0 });
});

test('rejects self, user 1, bad ids and unknown players', async () => {
  const sender = await player(5);
  expect((await send(sender, sender.id)).status).toBe(400);
  expect((await send(sender, 1)).status).toBe(400);
  expect((await send(sender, 'abc')).status).toBe(400);
  expect((await send(sender, 999999)).status).toBe(404);
  const uninitialized = await createTestUser({ initialized: false });
  expect((await send(sender, uninitialized.id)).status).toBe(404);
  expect(await bombs(sender.id)).toBe(5);
});

test('one live bomb per sender per target', async () => {
  const sender = await player(5);
  const target = await player();
  expect((await send(sender, target.id)).status).toBe(200);
  expect((await send(sender, target.id)).status).toBe(409);
  expect(await bombs(sender.id)).toBe(4);
});

test('at most 3 live bombs on a target', async () => {
  const target = await player();
  for (let i = 0; i < 3; i++)
    await createTaskUserRow(target.id, BOMB_TASK_MIN, { is_bomb: 1, bomb_status: 0, completed_at: new Date(Date.now() + 60000) });
  const sender = await player(1);
  expect((await send(sender, target.id)).status).toBe(409);
  expect(await bombs(sender.id)).toBe(1);
});

test('deleting the sender keeps the bomb but clears sent_by', async () => {
  const sender = await player(1);
  const target = await player();
  await send(sender, target.id);
  await deleteUser(sender.id);
  const task = await knex('taskusers').where({ user_id: target.id }).first();
  expect(task.sent_by).toBeNull();
});
