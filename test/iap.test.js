'use strict';

// Google Play Billing: POST /iap/google/verify, POST /play/rtdn/:secret, the reconcile helpers.
// utils/googlePlay.js is mocked (its own unit tests are in googlePlay.test.js); the error
// classes stay real so instanceof checks work.

jest.mock('../utils/googlePlay', () => {
  const actual = jest.requireActual('../utils/googlePlay');
  return {
    ...actual,
    isConfigured: jest.fn(() => true),
    getProductPurchase: jest.fn(),
    consumeProductPurchase: jest.fn(),
    listVoidedPurchases: jest.fn()
  };
});

const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { mintAccessToken } = require('./helpers/auth');
const { createTestUser, createScores, createJewels } = require('./helpers/fixtures');
const googlePlay = require('../utils/googlePlay');
const config = require('../utils/config');
const { retryPendingConsumes, reconcileVoided, hashToken } = require('../utils/playPurchases');

let seq = 0;
function purchase(userId, overrides = {}) {
  seq++;
  return {
    purchaseState: 0,
    consumptionState: 0,
    orderId: `GPA.0000-${seq}`,
    purchaseTimeMillis: String(Date.now()),
    obfuscatedExternalAccountId: String(userId),
    ...overrides
  };
}

async function player(jewels = { 0: 5, 1: 100 }) {
  const user = await createTestUser();
  await createScores(user.id);
  await createJewels(user.id, jewels);
  return user;
}

function verify(user, productId, purchaseToken) {
  return request().post('/iap/google/verify')
    .set('Authorization', `Bearer ${mintAccessToken(user.id)}`)
    .send({ productId, purchaseToken });
}

async function jewelCount(userId, type) {
  const row = await knex('jewels').where({ user_id: userId, jeweltype_id: type }).first('count');
  return row.count;
}

function rtdn(notification, secret = config.playRtdnSecret) {
  const data = Buffer.from(JSON.stringify({ version: '1.0', packageName: config.playPackageName, ...notification })).toString('base64');
  return request().post(`/play/rtdn/${secret}`).send({ message: { data, messageId: '1' }, subscription: 's' });
}

beforeAll(() => { config.playPackageName = 'net.jewelchat.test'; });

beforeEach(() => {
  googlePlay.isConfigured.mockReset().mockReturnValue(true);
  googlePlay.getProductPurchase.mockReset();
  googlePlay.consumeProductPurchase.mockReset().mockResolvedValue({});
  googlePlay.listVoidedPurchases.mockReset();
});

describe('GET /iap/products', () => {
  test('lists the catalog', async () => {
    const res = await request().get('/iap/products').set('Authorization', `Bearer ${mintAccessToken(1)}`);
    expect(res.status).toBe(200);
    expect(res.body.products.map(p => p.productId).sort()).toEqual(['coins_100', 'coins_50', 'coins_500', 'diamond_1', 'diamonds_10', 'diamonds_5']);
    expect(res.body.products).toEqual(expect.arrayContaining([{ productId: 'coins_500', grant: { coins: 500 } }]));
  });
});

describe('POST /iap/google/verify', () => {
  test('credits diamonds, logs it, consumes and returns balances', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));

    const res = await verify(user, 'diamonds_10', 'tok-d');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ credited: true, alreadyProcessed: false, balances: { diamonds: 15, coins: 100 } });
    expect(googlePlay.getProductPurchase).toHaveBeenCalledWith('diamonds_10', 'tok-d');
    expect(googlePlay.consumeProductPurchase).toHaveBeenCalledWith('diamonds_10', 'tok-d');

    const row = await knex('iap_purchases').where({ user_id: user.id }).first();
    expect(row).toMatchObject({ product_id: 'diamonds_10', status: 'credited', token_hash: hashToken('tok-d') });
    expect(row.consumed_at).not.toBeNull();
    const log = await knex('diamondlog').where({ user_id: user.id }).first();
    expect(log.count).toBe(10);
  });

  test('credits coins, multiplied by quantity', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValueOnce(purchase(user.id, { quantity: 2 }));
    expect((await verify(user, 'coins_500', 'tok-c')).status).toBe(200);

    expect(await jewelCount(user.id, 1)).toBe(1100);
    expect(await jewelCount(user.id, 0)).toBe(5);
    expect((await knex('coinlog').where({ user_id: user.id }).first()).count).toBe(1000);
  });

  test('a user with no jewels row yet gets one', async () => {
    const user = await createTestUser();
    await createScores(user.id);
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    expect((await verify(user, 'diamonds_5', 'tok-new')).status).toBe(200);
    expect(await jewelCount(user.id, 0)).toBe(5);
  });

  test('is idempotent per token', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    await verify(user, 'diamonds_10', 'tok-i');
    const res = await verify(user, 'diamonds_10', 'tok-i');

    expect(res.status).toBe(200);
    expect(res.body.alreadyProcessed).toBe(true);
    expect(await jewelCount(user.id, 0)).toBe(15);
    expect(googlePlay.getProductPurchase).toHaveBeenCalledTimes(1);
  });

  test('a token credited to another user is a 409', async () => {
    const a = await player();
    const b = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(a.id));
    await verify(a, 'diamonds_10', 'tok-x');
    const res = await verify(b, 'diamonds_10', 'tok-x');
    expect(res.status).toBe(409);
    expect(await jewelCount(b.id, 0)).toBe(5);
  });

  test('a pending purchase credits nothing', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id, { purchaseState: 2 }));
    const res = await verify(user, 'diamonds_10', 'tok-p');
    expect(res.status).toBe(202);
    expect(res.body.pending).toBe(true);
    expect(await knex('iap_purchases').count({ n: '*' }).first()).toEqual({ n: 0 });
    expect(googlePlay.consumeProductPurchase).not.toHaveBeenCalled();
  });

  test('a canceled purchase is a 400', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id, { purchaseState: 1 }));
    expect((await verify(user, 'diamonds_10', 'tok-cx')).status).toBe(400);
  });

  test('an account id mismatch is a 403', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id + 1000));
    expect((await verify(user, 'diamonds_10', 'tok-m')).status).toBe(403);
    expect(await jewelCount(user.id, 0)).toBe(5);
  });

  test('an already-consumed token we never credited is a 409', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id, { consumptionState: 1 }));
    expect((await verify(user, 'diamonds_10', 'tok-r')).status).toBe(409);
  });

  test('an invalid token is a 400', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockRejectedValue(new googlePlay.InvalidTokenError('nope'));
    expect((await verify(user, 'diamonds_10', 'tok-bad')).status).toBe(400);
  });

  test('validates the product and token', async () => {
    const user = await player();
    expect((await verify(user, 'gold_bars', 'tok')).status).toBe(400);
    expect((await verify(user, 'diamonds_10', '')).status).toBe(400);
    expect((await verify(user, 'diamonds_10', 'x'.repeat(2001))).status).toBe(400);
    expect(googlePlay.getProductPurchase).not.toHaveBeenCalled();
  });

  test('a consume failure still credits, and the consume is retried later', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    googlePlay.consumeProductPurchase.mockRejectedValueOnce(new Error('HTTP 503'));

    const res = await verify(user, 'diamonds_10', 'tok-cf');
    expect(res.status).toBe(200);
    expect((await knex('iap_purchases').first('consumed_at')).consumed_at).toBeNull();

    expect(await retryPendingConsumes()).toEqual({ attempted: 1, consumed: 1 });
    expect((await knex('iap_purchases').first('consumed_at')).consumed_at).not.toBeNull();
  });

  test('503 when Play billing is not configured', async () => {
    const user = await player();
    googlePlay.isConfigured.mockReturnValue(false);
    expect((await verify(user, 'diamonds_10', 'tok')).status).toBe(503);
  });

  test('requires a JWT', async () => {
    const res = await request().post('/iap/google/verify').send({ productId: 'diamonds_10', purchaseToken: 't' });
    expect(res.status).toBe(401);
  });
});

describe('POST /play/rtdn/:secret', () => {
  test('a wrong secret is a 404', async () => {
    const res = await rtdn({ testNotification: { version: '1.0' } }, 'wrong');
    expect(res.status).toBe(404);
  });

  test('a test notification is acked', async () => {
    expect((await rtdn({ testNotification: { version: '1.0' } })).status).toBe(204);
  });

  test('a voided purchase is revoked, clamped at zero, once', async () => {
    const user = await player({ 0: 5, 1: 100 });
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    await verify(user, 'coins_500', 'tok-v'); // 600 coins
    await knex('jewels').where({ user_id: user.id, jeweltype_id: 1 }).update({ count: 300 }); // spent 300

    const voided = { voidedPurchaseNotification: { purchaseToken: 'tok-v', orderId: 'o', productType: 2, refundType: 1 } };
    expect((await rtdn(voided)).status).toBe(204);

    expect(await jewelCount(user.id, 1)).toBe(0);
    const row = await knex('iap_purchases').first();
    expect(row.status).toBe('revoked');
    const shortfall = typeof row.revoke_shortfall === 'string' ? JSON.parse(row.revoke_shortfall) : row.revoke_shortfall;
    expect(shortfall).toEqual({ coins: 200 });
    expect((await knex('coinlog').where({ user_id: user.id }).where('count', '<', 0).first()).count).toBe(-300);

    // Redelivery is a no-op.
    await knex('jewels').where({ user_id: user.id, jeweltype_id: 1 }).update({ count: 10 });
    expect((await rtdn(voided)).status).toBe(204);
    expect(await jewelCount(user.id, 1)).toBe(10);
  });

  test('a revoked token cannot be verified again', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    await verify(user, 'diamonds_5', 'tok-rv');
    await rtdn({ voidedPurchaseNotification: { purchaseToken: 'tok-rv', orderId: 'o', productType: 2 } });
    expect(await jewelCount(user.id, 0)).toBe(5);
    expect((await verify(user, 'diamonds_5', 'tok-rv')).status).toBe(409);
  });

  test('a PURCHASED notification credits through the account id', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    const res = await rtdn({ oneTimeProductNotification: { version: '1.0', notificationType: 1, purchaseToken: 'tok-n', sku: 'diamond_1' } });
    expect(res.status).toBe(204);
    expect(await jewelCount(user.id, 0)).toBe(6);

    // The client verifying afterwards gets the already-credited answer.
    const v = await verify(user, 'diamond_1', 'tok-n');
    expect(v.body).toMatchObject({ credited: true, alreadyProcessed: true, balances: { diamonds: 6 } });
  });

  test('a PURCHASED notification without an account id is left for the client', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id, { obfuscatedExternalAccountId: undefined }));
    await rtdn({ oneTimeProductNotification: { notificationType: 1, purchaseToken: 'tok-na', sku: 'diamond_1' } });
    expect(await jewelCount(user.id, 0)).toBe(5);
  });

  test('a transient Play error is a 500 so Pub/Sub retries', async () => {
    const user = await player();
    googlePlay.getProductPurchase.mockRejectedValue(new googlePlay.PlayApiError('HTTP 503', 503));
    const res = await rtdn({ oneTimeProductNotification: { notificationType: 1, purchaseToken: 'tok-t', sku: 'diamond_1' } });
    expect(res.status).toBe(500);
    expect(await jewelCount(user.id, 0)).toBe(5);
  });
});

describe('reconcileVoided', () => {
  test('revokes every voided purchase across pages', async () => {
    const user = await player({ 0: 5, 1: 100 });
    googlePlay.getProductPurchase.mockResolvedValue(purchase(user.id));
    await verify(user, 'coins_50', 'tok-1');
    await verify(user, 'coins_500', 'tok-2');

    googlePlay.listVoidedPurchases
      .mockResolvedValueOnce({ voidedPurchases: [{ purchaseToken: 'tok-1', orderId: 'a' }], tokenPagination: { nextPageToken: 'p2' } })
      .mockResolvedValueOnce({ voidedPurchases: [{ purchaseToken: 'tok-2', orderId: 'b' }, { purchaseToken: 'unknown', orderId: 'c' }] });

    expect(await reconcileVoided(30)).toEqual({ seen: 3, revoked: 2 });
    expect(googlePlay.listVoidedPurchases).toHaveBeenLastCalledWith(expect.objectContaining({ pageToken: 'p2' }));
    expect(await jewelCount(user.id, 1)).toBe(100);
  });
});

describe('GET /iap/purchases', () => {
  function history(user, query = '') {
    return request().get(`/iap/purchases${query}`).set('Authorization', `Bearer ${mintAccessToken(user.id)}`);
  }

  test('lists only the caller\'s purchases, newest first, revoked included', async () => {
    const user = await player();
    const other = await player();
    googlePlay.getProductPurchase
      .mockResolvedValueOnce(purchase(user.id, { orderId: 'GPA.h-1' }))
      .mockResolvedValueOnce(purchase(user.id, { orderId: 'GPA.h-2', quantity: 2 }))
      .mockResolvedValueOnce(purchase(other.id, { orderId: 'GPA.h-3' }));
    await verify(user, 'diamonds_5', 'tok-h1');
    await verify(user, 'coins_50', 'tok-h2');
    await verify(other, 'coins_100', 'tok-h3');
    await knex('iap_purchases').where({ order_id: 'GPA.h-1' }).update({ status: 'revoked', revoked_at: new Date() });

    const res = await history(user);

    expect(res.status).toBe(200);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.purchases.map(p => p.orderId)).toEqual(['GPA.h-2', 'GPA.h-1']);
    expect(res.body.purchases[0]).toMatchObject({ productId: 'coins_50', quantity: 2, grant: { coins: 100 }, status: 'credited' });
    expect(res.body.purchases[0].purchaseTime).toBeTruthy();
    expect(res.body.purchases[1]).toMatchObject({ productId: 'diamonds_5', grant: { diamonds: 5 }, status: 'revoked' });
    expect(res.body.purchases[1].revokedAt).toBeTruthy();
    expect(res.body.purchases[0]).not.toHaveProperty('purchase_token');
  });

  test('pages with before + limit', async () => {
    const user = await player();
    for (let i = 0; i < 3; i++) {
      googlePlay.getProductPurchase.mockResolvedValueOnce(purchase(user.id, { orderId: `GPA.p-${i}` }));
      await verify(user, 'coins_50', `tok-p${i}`);
    }

    const first = await history(user, '?limit=2');
    expect(first.body.purchases.map(p => p.orderId)).toEqual(['GPA.p-2', 'GPA.p-1']);
    expect(first.body.hasMore).toBe(true);

    const second = await history(user, `?limit=2&before=${first.body.purchases[1].id}`);
    expect(second.body.purchases.map(p => p.orderId)).toEqual(['GPA.p-0']);
    expect(second.body.hasMore).toBe(false);
  });

  test('needs a JWT', async () => {
    expect((await request().get('/iap/purchases')).status).toBe(401);
  });
});
