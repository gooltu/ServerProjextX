'use strict';

// Unit tests for utils/googlePlay.js. node-fetch is auto-mocked (__mocks__/node-fetch.js).

jest.mock('google-auth-library', () => ({
  JWT: jest.fn().mockImplementation(() => ({ getAccessToken: jest.fn().mockResolvedValue({ token: 'access-tok' }) }))
}));

const fetch = require('node-fetch');
const config = require('../utils/config');
const googlePlay = require('../utils/googlePlay');

const ORIGINAL = { pkg: config.playPackageName, email: config.playClientEmail, key: config.playPrivateKey };

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)) };
}

beforeEach(() => {
  fetch.mockReset();
  Object.assign(config, { playPackageName: 'net.jewelchat.test', playClientEmail: 'sa@example.iam.gserviceaccount.com', playPrivateKey: 'KEY' });
});

afterAll(() => {
  Object.assign(config, { playPackageName: ORIGINAL.pkg, playClientEmail: ORIGINAL.email, playPrivateKey: ORIGINAL.key });
});

test('getProductPurchase calls the products.get endpoint with a bearer token', async () => {
  fetch.mockResolvedValue(reply(200, { purchaseState: 0, orderId: 'GPA.1' }));
  const out = await googlePlay.getProductPurchase('diamonds_10', 'a/b+c');
  expect(out).toEqual({ purchaseState: 0, orderId: 'GPA.1' });
  const [url, opts] = fetch.mock.calls[0];
  expect(url).toBe('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/net.jewelchat.test/purchases/products/diamonds_10/tokens/a%2Fb%2Bc');
  expect(opts).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer access-tok' } });
});

test('consumeProductPurchase POSTs :consume and tolerates an empty body', async () => {
  fetch.mockResolvedValue(reply(204));
  await expect(googlePlay.consumeProductPurchase('coins_50', 'tok')).resolves.toEqual({});
  expect(fetch.mock.calls[0][0]).toMatch(/\/products\/coins_50\/tokens\/tok:consume$/);
  expect(fetch.mock.calls[0][1].method).toBe('POST');
});

test('listVoidedPurchases passes the one-time type, start time and page token', async () => {
  fetch.mockResolvedValue(reply(200, { voidedPurchases: [] }));
  await googlePlay.listVoidedPurchases({ startTime: 123, pageToken: 'p2' });
  const url = new URL(fetch.mock.calls[0][0]);
  expect(url.pathname).toMatch(/\/purchases\/voidedpurchases$/);
  expect(Object.fromEntries(url.searchParams)).toEqual({ type: '0', startTime: '123', token: 'p2', maxResults: '1000' });
});

test('400/404/410 are InvalidTokenError, other failures PlayApiError', async () => {
  for (const status of [400, 404, 410]) {
    fetch.mockResolvedValueOnce(reply(status, { error: {} }));
    await expect(googlePlay.getProductPurchase('diamonds_10', 't')).rejects.toBeInstanceOf(googlePlay.InvalidTokenError);
  }
  fetch.mockResolvedValueOnce(reply(503, { error: {} }));
  await expect(googlePlay.getProductPurchase('diamonds_10', 't')).rejects.toBeInstanceOf(googlePlay.PlayApiError);
});

test('unconfigured is NotConfiguredError, without calling Google', async () => {
  config.playPackageName = null;
  expect(googlePlay.isConfigured()).toBe(false);
  await expect(googlePlay.getProductPurchase('diamonds_10', 't')).rejects.toBeInstanceOf(googlePlay.NotConfiguredError);
  expect(fetch).not.toHaveBeenCalled();
});
