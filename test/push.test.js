'use strict';

const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const { getMessaging } = require('firebase-admin/messaging');
const { cert, getApp } = require('firebase-admin/app');

// The shared send() mock from __mocks__/firebase-admin/messaging.js.
const send = getMessaging().send;
const { buildFcmMessage, parseSender } = require('../utils/buildFcmMessage');

const SECRET = 'dev-push-secret';
const pushPath = (secret, token) => `/mongooseim/pushnotification/${secret}/v3/notification/${token}`;

describe('buildFcmMessage', () => {
  test('1:1 message: title is sender name, data carries the bare sender JID', () => {
    const msg = buildFcmMessage({
      deviceToken: 'tok',
      payload: { service: 'fcm', mode: 'prod', alert: { title: '42@jewelchat.net', body: 'hi there', badge: 1 } },
      senderName: 'Asha'
    });
    expect(msg).toEqual({
      token: 'tok',
      notification: { title: 'Asha', body: 'hi there' },
      data: { chatRoomJid: '42@jewelchat.net', title: 'Asha', isGroup: 'false' },
      android: { priority: 'high', notification: { channelId: 'messages', tag: '42@jewelchat.net' } }
    });
  });

  test('group message: room JID, occupant resource stripped, generic title', () => {
    const msg = buildFcmMessage({
      deviceToken: 'tok',
      payload: { alert: { title: 'abc123@muclight.jewelchat.net/42@jewelchat.net', body: 'yo' } },
      senderName: null
    });
    expect(msg.data).toEqual({ chatRoomJid: 'abc123@muclight.jewelchat.net', title: '', isGroup: 'true' });
    expect(msg.notification.title).toBe('New group message');
    expect(parseSender('abc123@muclight.jewelchat.net/42@jewelchat.net').senderUserId).toBe('42');
  });

  test('empty body falls back, missing title is unusable', () => {
    expect(buildFcmMessage({ deviceToken: 't', payload: { alert: { title: '1@jewelchat.net', body: '' } } }).notification.body).toBe('New message');
    expect(buildFcmMessage({ deviceToken: 't', payload: { alert: {} } })).toBeNull();
    expect(buildFcmMessage({ deviceToken: '', payload: { alert: { title: '1@jewelchat.net' } } })).toBeNull();
  });
});

describe('POST /mongooseim/pushnotification/:secret/v3/notification/:deviceid', () => {
  const ENV_KEYS = ['project_id', 'private_key', 'client_email'];
  const saved = {};

  beforeEach(() => {
    ENV_KEYS.forEach(k => { saved[k] = process.env[k]; process.env[k] = 'x'; });
    send.mockClear();
    send.mockResolvedValue('ok');
  });
  afterEach(() => {
    ENV_KEYS.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  });

  test('wrong secret is a 404 and sends nothing', async () => {
    const res = await request().post(pushPath('nope', 'tok')).send({ alert: { title: '1@jewelchat.net', body: 'x' } });
    expect(res.status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  test('old unsecured path no longer exists', async () => {
    const res = await request().post('/mongooseim/pushnotification/v3/notification/tok').send({});
    expect(res.status).toBe(404);
  });

  test('resolves the sender name by user id and sends via FCM', async () => {
    const sender = await createTestUser({ name: 'Ravi' });
    const res = await request().post(pushPath(SECRET, 'device-token-1'))
      .send({ service: 'fcm', alert: { title: `${sender.id}@jewelchat.net`, body: 'hello' } });

    expect(res.status).toBe(200);
    expect(res.body.error).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][0];
    expect(sent.token).toBe('device-token-1');
    expect(sent.notification).toEqual({ title: 'Ravi', body: 'hello' });
    expect(sent.data.chatRoomJid).toBe(`${sender.id}@jewelchat.net`);

    // Lazily initialized from the service-account env vars, then sent through that app.
    expect(cert).toHaveBeenCalledWith({ projectId: 'x', privateKey: 'x', clientEmail: 'x' });
    expect(getMessaging).toHaveBeenLastCalledWith(getApp());
  });

  test('a stale FCM token still answers 200', async () => {
    send.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'messaging/registration-token-not-registered' }));
    const res = await request().post(pushPath(SECRET, 'stale')).send({ alert: { title: '5@jewelchat.net', body: 'x' } });
    expect(res.status).toBe(200);
  });

  test('without Firebase credentials the push is dropped, not errored', async () => {
    ENV_KEYS.forEach(k => delete process.env[k]);
    const res = await request().post(pushPath(SECRET, 'tok')).send({ alert: { title: '5@jewelchat.net', body: 'x' } });
    expect(res.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('POST /mongooseim/remove_user', () => {
  test('204 for an existing user, 404 otherwise', async () => {
    const user = await createTestUser();
    const ok = await request().post('/mongooseim/remove_user').type('form').send({ user: String(user.id), server: 'jewelchat.net' });
    expect(ok.status).toBe(204);
    const missing = await request().post('/mongooseim/remove_user').type('form').send({ user: '999999', server: 'jewelchat.net' });
    expect(missing.status).toBe(404);
  });
});
