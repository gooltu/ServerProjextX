'use strict';

const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const { mintAccessToken } = require('./helpers/auth');
const { __mocks: s3Mocks } = require('aws-sdk');

function headResolves(value) {
  s3Mocks.headObject.mockImplementationOnce(() => ({ promise: () => Promise.resolve(value) }));
}

function headRejects(err) {
  s3Mocks.headObject.mockImplementationOnce(() => ({ promise: () => Promise.reject(err) }));
}

describe('POST /deleteProfilePic', () => {
  test('overwrites only the caller\'s own profile pic key with an empty object', async () => {
    s3Mocks.putObject.mockClear();
    const user = await createTestUser();

    const res = await request().post('/deleteProfilePic')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`)
      .send({ userId: user.id + 1 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ error: false });
    expect(s3Mocks.putObject).toHaveBeenCalledTimes(1);
    expect(s3Mocks.putObject).toHaveBeenCalledWith(expect.objectContaining({
      Bucket: 'jewelchat-uploads-prod',
      Key: `uploads/${user.id}/profile`,
      Body: ''
    }));
  });

  test('requires auth', async () => {
    const res = await request().post('/deleteProfilePic').send({});
    expect(res.status).toBe(401);
  });
});

describe('POST /getProfilePicDownloadUrl', () => {
  test('signs a URL when the pic exists', async () => {
    const user = await createTestUser();
    headResolves({ ContentLength: 2048 });

    const res = await request().post('/getProfilePicDownloadUrl')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`).send({});

    expect(res.body).toEqual({ error: false, downloadUrl: 'https://mock-s3-url.test/signed' });
  });

  test('reports no picture for a removed (empty) pic', async () => {
    const user = await createTestUser();
    headResolves({ ContentLength: 0 });

    const res = await request().post('/getProfilePicDownloadUrl')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`).send({ userId: 42 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ error: true, message: 'No profile picture' });
  });

  test('reports no picture when none was ever uploaded', async () => {
    const user = await createTestUser();
    headRejects(Object.assign(new Error('NotFound'), { code: 'NotFound', statusCode: 404 }));

    const res = await request().post('/getProfilePicDownloadUrl')
      .set('Authorization', `Bearer ${mintAccessToken(user.id)}`).send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ error: true, message: 'No profile picture' });
  });
});
