'use strict';

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { createTestUser, createScores, createJewels } = require('./helpers/fixtures');
const { mintAccessToken } = require('./helpers/auth');
const { pollUntil } = require('./helpers/poll');

// Achievement catalog (db/seeds/development/shows_seed1.js):
// 1: invites (count of invite rows >= level), diamond 1
// 2: jeweltype 2 total_count >= level, diamond 1
// 3-17: jeweltype <id> total_count >= level * 10 (e.g. 4 -> diamond 1, 16 -> diamond 3)
// 18-32: referred users (jcusers.reference = phone) at a minimum score level >= level, diamond 3
// Completing one credits diamonds (jewels type 0), bumps achievementusers.level by 5 and
// writes a diamondlog row. achievementusers.level defaults to 2.

async function authedUser(overrides = {}) {
  const user = await createTestUser(overrides);
  return { user, token: mintAccessToken(user.id) };
}

async function createAchievementUser(userId, achievementId, level = 2) {
  const [id] = await knex('achievementusers').insert({ user_id: userId, achievement_id: achievementId, level });
  return id;
}

function redeem(token, id) {
  return request().post('/redeemAchievement').set('Authorization', `Bearer ${token}`).send({ id });
}

// complete_achievement responds before its transaction commits, so wait for the level bump.
async function waitForLevel(achievementUserId, level) {
  return pollUntil(async () => {
    const row = await knex('achievementusers').where({ id: achievementUserId }).first();
    return row.level === level ? row : null;
  });
}

describe('achievements.js', () => {

  describe('getAchievements / getUsersAchievement', () => {
    test('getAchievements returns the seeded catalog', async () => {
      const { token } = await authedUser();

      const res = await request().post('/getAchievements').set('Authorization', `Bearer ${token}`).send({});

      expect(res.body.error).toBe(false);
      expect(res.body.achievements).toHaveLength(32);
      expect(res.body.achievements[0]).toMatchObject({ achievement_id: 1, diamond: 1 });
    });

    test('getUsersAchievement returns only the caller\'s rows, ordered by achievement_id', async () => {
      const { user, token } = await authedUser();
      const other = await createTestUser();
      await createAchievementUser(user.id, 4);
      await createAchievementUser(user.id, 2);
      await createAchievementUser(other.id, 3);

      const res = await request().post('/getUsersAchievement').set('Authorization', `Bearer ${token}`).send({});

      expect(res.body.error).toBe(false);
      expect(res.body.userachievements.map(a => a.achievement_id)).toEqual([2, 4]);
    });
  });

  describe('redeemAchievement', () => {
    test('jewel achievement (id 2) complete: credits diamonds, bumps level by 5, logs it', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 10, 2: 2 });
      const auId = await createAchievementUser(user.id, 2, 2);

      const res = await redeem(token, auId);
      expect(res.body).toEqual({ error: false, percent: 100 });

      await waitForLevel(auId, 7);
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(diamonds.count).toBe(11);
      expect(diamonds.total_count).toBe(11);

      const logs = await knex('diamondlog').where({ user_id: user.id });
      expect(logs).toHaveLength(1);
      expect(logs[0].count).toBe(1);
      expect(logs[0].logtext).toContain(`Achievement User ID ${auId}`);
    });

    test('jewel achievement (id 4) incomplete: returns percent toward level*10, changes nothing', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 10, 4: 5 });
      const auId = await createAchievementUser(user.id, 4, 2);

      const res = await redeem(token, auId);
      expect(res.body).toEqual({ error: false, percent: 25 }); // 5 of 20

      const row = await knex('achievementusers').where({ id: auId }).first();
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(row.level).toBe(2);
      expect(diamonds.count).toBe(10);
      expect(await knex('diamondlog').where({ user_id: user.id })).toHaveLength(0);
    });

    test('jewel achievement (id 16) at exactly level*10 completes with that achievement\'s diamonds', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 0, 16: 20 });
      const auId = await createAchievementUser(user.id, 16, 2);

      const res = await redeem(token, auId);
      expect(res.body.percent).toBe(100);

      await waitForLevel(auId, 7);
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(diamonds.count).toBe(3);
    });

    test('invite achievement (id 1): partial progress, then completion', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 0 });
      const auId = await createAchievementUser(user.id, 1, 2);
      await knex('invite').insert({ user_id: user.id, invitee: 918000000001 });

      const partial = await redeem(token, auId);
      expect(partial.body).toEqual({ error: false, percent: 50 });

      await knex('invite').insert({ user_id: user.id, invitee: 918000000002 });
      const done = await redeem(token, auId);
      expect(done.body.percent).toBe(100);

      await waitForLevel(auId, 7);
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(diamonds.count).toBe(1);
    });

    test('referral achievement (id 18) only counts referred users at score level >= 5', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 0 });
      const auId = await createAchievementUser(user.id, 18, 2);

      const ref1 = await createTestUser({ reference: user.phone });
      await createScores(ref1.id, { level: 5 });
      const lowRef = await createTestUser({ reference: user.phone });
      await createScores(lowRef.id, { level: 4 }); // below threshold, not counted

      const partial = await redeem(token, auId);
      expect(partial.body).toEqual({ error: false, percent: 50 });

      const ref2 = await createTestUser({ reference: user.phone });
      await createScores(ref2.id, { level: 9 });

      const done = await redeem(token, auId);
      expect(done.body.percent).toBe(100);

      await waitForLevel(auId, 7);
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(diamonds.count).toBe(3);
    });

    test('two concurrent redeems of the same achievement pay out exactly once', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 10, 2: 2 });
      const auId = await createAchievementUser(user.id, 2, 2);

      const results = await Promise.all([redeem(token, auId), redeem(token, auId)]);

      // One wins with 100%; the loser either reports already-redeemed (409) or, if it read
      // the row after the winner committed, sees the new level and gets partial progress.
      const wins = results.filter(r => r.status === 200 && r.body.percent === 100);
      expect(wins).toHaveLength(1);
      for (const r of results.filter(r => r !== wins[0])) {
        expect([200, 409]).toContain(r.status);
        if (r.status === 409) expect(r.body).toEqual({ error: true, message: 'Achievement already redeemed' });
        else expect(r.body.percent).toBeLessThan(100);
      }

      // Give any stray fire-and-forget transaction time to land before checking balances.
      await new Promise(r => setTimeout(r, 300));
      const row = await knex('achievementusers').where({ id: auId }).first();
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(row.level).toBe(7);
      expect(diamonds.count).toBe(11);
      expect(await knex('diamondlog').where({ user_id: user.id })).toHaveLength(1);
    });

    test('redeeming an already-completed level again does not pay out again', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 10 });
      await createJewels(user.id, { 0: 0, 2: 2 });
      const auId = await createAchievementUser(user.id, 2, 2);

      expect((await redeem(token, auId)).body.percent).toBe(100);
      await waitForLevel(auId, 7);

      const again = await redeem(token, auId); // now needs 7, has 2
      expect(again.body.percent).toBeLessThan(100);
      const diamonds = await knex('jewels').where({ user_id: user.id, jeweltype_id: 0 }).first();
      expect(diamonds.count).toBe(1);
    });

    test('rejects when the user\'s score level is below the achievement level', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 1 });
      await createJewels(user.id, { 0: 0, 2: 50 });
      const auId = await createAchievementUser(user.id, 2, 2);

      const res = await redeem(token, auId);

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: true, message: 'Illegal action' });
      expect((await knex('achievementusers').where({ id: auId }).first()).level).toBe(2);
    });

    test('rejects redeeming another user\'s achievement row', async () => {
      const { user } = await authedUser();
      await createScores(user.id, { level: 5 });
      await createJewels(user.id, { 0: 0, 2: 50 });
      const auId = await createAchievementUser(user.id, 2, 2);

      const { user: attacker, token: attackerToken } = await authedUser();
      await createScores(attacker.id, { level: 5 });

      const res = await redeem(attackerToken, auId);

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Illegal action');
      expect((await knex('achievementusers').where({ id: auId }).first()).level).toBe(2);
      expect(await knex('diamondlog')).toHaveLength(0);
    });

    test('rejects an unknown achievementusers id', async () => {
      const { user, token } = await authedUser();
      await createScores(user.id, { level: 5 });

      const res = await redeem(token, 999999);

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Illegal action');
    });

    test('requires a JWT', async () => {
      const res = await request().post('/redeemAchievement').send({ id: 1 });
      expect(res.status).toBe(401);
    });
  });
});
