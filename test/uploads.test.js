'use strict';

const request = require('./helpers/app');
const { createTestUser } = require('./helpers/fixtures');
const { mintAccessToken } = require('./helpers/auth');
const { s3Mocks, getSignedUrl, signedWith, GetObjectCommand, PutObjectCommand } = require('./helpers/s3');

const BUCKET = 'jewelchat-uploads-prod';
// A HEAD error has no body, so AWS SDK v3 can only name it by status (test/s3.test.js checks
// this against the real SDK). What S3 answers for a missing key when the caller has no
// s3:ListBucket (this server's role) is 403, which v3 names just 'Unknown'.
const headError = (name, status) =>
  Object.assign(new Error('UnknownError'), { name, $fault: status < 500 ? 'client' : 'server', $metadata: { httpStatusCode: status } });
const missingKey = () => headError('Unknown', 403);
const notFound = () => headError('NotFound', 404);

// headObject answers per key: an object, an Error (rejected), or undefined (403, missing).
function headByKey(byKey) {
  s3Mocks.headObject.mockImplementation(({ Key }) => {
    const value = byKey[Key];
    if (value === undefined) return Promise.reject(missingKey());
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve(value);
  });
}

const daysAgo = days => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

async function authed(path, body, userId) {
  const user = userId ? { id: userId } : await createTestUser();
  return request().post(path).set('Authorization', `Bearer ${mintAccessToken(user.id)}`).send(body);
}

afterEach(() => {
  s3Mocks.headObject.mockReset();
  s3Mocks.headObject.mockImplementation(() => Promise.resolve({ ContentLength: 1024 }));
});

describe('POST /getProfilePicUploadUrl', () => {
  test('signs a PUT for the full photo and the small copy', async () => {
    getSignedUrl.mockClear();
    const user = await createTestUser();
    const res = await authed('/getProfilePicUploadUrl', { contentType: 'image/jpeg' }, user.id);

    expect(res.body).toEqual({
      error: false,
      uploadUrl: 'https://mock-s3-url.test/signed',
      key: `uploads/profiles/${user.id}/profile`,
      thumbUploadUrl: 'https://mock-s3-url.test/signed',
      thumbKey: `uploads/profiles/${user.id}/profile_thumb`
    });
    expect(getSignedUrl).toHaveBeenCalledTimes(2);
    for (const Key of [`uploads/profiles/${user.id}/profile`, `uploads/profiles/${user.id}/profile_thumb`]) {
      expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(PutObjectCommand, { Bucket: BUCKET, Key, ContentType: 'image/jpeg' }, 300));
    }
  });
});

describe('POST /deleteProfilePic', () => {
  test("empties only the caller's own keys, current and legacy", async () => {
    s3Mocks.putObject.mockClear();
    const user = await createTestUser();
    const res = await authed('/deleteProfilePic', { userId: user.id + 1 }, user.id);

    expect(res.body).toEqual({ error: false });
    expect(s3Mocks.putObject).toHaveBeenCalledTimes(4);
    for (const Key of [
      `uploads/profiles/${user.id}/profile`, `uploads/profiles/${user.id}/profile_thumb`,
      `uploads/${user.id}/profile`, `uploads/${user.id}/profile_thumb`
    ]) {
      expect(s3Mocks.putObject).toHaveBeenCalledWith(expect.objectContaining({ Bucket: BUCKET, Key, Body: '' }));
    }
  });

  test('requires auth', async () => {
    const res = await request().post('/deleteProfilePic').send({});
    expect(res.status).toBe(401);
  });
});

describe('POST /getProfilePicDownloadUrl', () => {
  const full = { ContentLength: 400000, ETag: '"full-v1"', LastModified: daysAgo(10) };
  const thumb = { ContentLength: 20000, ETag: '"thumb-v1"', LastModified: daysAgo(10) };

  test('full by default, with its version', async () => {
    headByKey({ 'uploads/profiles/42/profile': full, 'uploads/profiles/42/profile_thumb': thumb });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42 });
    expect(res.body).toEqual({
      error: false, downloadUrl: 'https://mock-s3-url.test/signed', version: '"full-v1"', variant: 'full'
    });
  });

  test('the small copy when asked and it is current', async () => {
    getSignedUrl.mockClear();
    headByKey({ 'uploads/profiles/42/profile': full, 'uploads/profiles/42/profile_thumb': thumb });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.body).toMatchObject({ error: false, version: '"thumb-v1"', variant: 'thumb' });
    expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(GetObjectCommand, { Bucket: BUCKET, Key: 'uploads/profiles/42/profile_thumb' }, 300));
  });

  test('the full photo when there is no small copy (older uploads)', async () => {
    headByKey({ 'uploads/profiles/42/profile': full });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.body).toMatchObject({ error: false, version: '"full-v1"', variant: 'full' });
  });

  test('the full photo when the small copy is older than it', async () => {
    const newerFull = { ...full, ETag: '"full-v2"', LastModified: daysAgo(9) };
    headByKey({ 'uploads/profiles/42/profile': newerFull, 'uploads/profiles/42/profile_thumb': thumb });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.body).toMatchObject({ version: '"full-v2"', variant: 'full' });
  });

  test('noPicture for a removed (empty) photo', async () => {
    headByKey({ 'uploads/profiles/42/profile': { ...full, ContentLength: 0 }, 'uploads/profiles/42/profile_thumb': { ...thumb, ContentLength: 0 } });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ error: true, noPicture: true, message: 'No profile picture' });
  });

  test('noPicture when none was ever uploaded', async () => {
    headByKey({});
    const res = await authed('/getProfilePicDownloadUrl', {});
    expect(res.body).toEqual({ error: true, noPicture: true, message: 'No profile picture' });
  });

  test('a 404 for a missing key (a role with s3:ListBucket) is noPicture too', async () => {
    headByKey({ 'uploads/profiles/42/profile': notFound() });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42 });
    expect(res.body).toEqual({ error: true, noPicture: true, message: 'No profile picture' });
  });

  test('an S3 failure is an error, not noPicture', async () => {
    headByKey({ 'uploads/profiles/42/profile': headError('Unknown', 500) });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42 });
    expect(res.body.noPicture).toBeUndefined();
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  test('falls back to the legacy keys when the current ones are missing', async () => {
    getSignedUrl.mockClear();
    headByKey({ 'uploads/42/profile': full, 'uploads/42/profile_thumb': thumb });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.body).toMatchObject({ error: false, version: '"thumb-v1"', variant: 'thumb' });
    expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(GetObjectCommand, { Bucket: BUCKET, Key: 'uploads/42/profile_thumb' }, 300));
  });

  test('noPicture once the photo is older than 60 days', async () => {
    const old = { ...full, LastModified: daysAgo(61) };
    headByKey({ 'uploads/profiles/42/profile': old, 'uploads/profiles/42/profile_thumb': { ...thumb, LastModified: daysAgo(61) } });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42, variant: 'thumb' });
    expect(res.body).toEqual({ error: true, noPicture: true, message: 'No profile picture' });
  });

  test('a legacy photo older than 60 days is noPicture too', async () => {
    headByKey({ 'uploads/42/profile': { ...full, LastModified: daysAgo(90) } });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42 });
    expect(res.body).toEqual({ error: true, noPicture: true, message: 'No profile picture' });
  });

  test('a photo 59 days old is still served', async () => {
    headByKey({ 'uploads/profiles/42/profile': { ...full, LastModified: daysAgo(59) } });
    const res = await authed('/getProfilePicDownloadUrl', { userId: 42 });
    expect(res.body).toMatchObject({ error: false, variant: 'full' });
  });
});

describe('POST /getUploadUrl', () => {
  test('puts chat media under uploads/media/<userId>/', async () => {
    getSignedUrl.mockClear();
    const user = await createTestUser();
    const res = await authed('/getUploadUrl', { filename: 'a b.jpg', contentType: 'image/jpeg' }, user.id);
    expect(res.body.error).toBe(false);
    expect(res.body.uploadUrl).toBe('https://mock-s3-url.test/signed');
    expect(res.body.key).toMatch(new RegExp(`^uploads/media/${user.id}/[0-9a-f-]{36}-a_b\\.jpg$`));
    expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(PutObjectCommand, { Bucket: BUCKET, Key: res.body.key, ContentType: 'image/jpeg' }, 300));
  });
});

describe('POST /getDownloadUrl', () => {
  test('signs a GET without asking S3 anything', async () => {
    s3Mocks.headObject.mockClear();
    getSignedUrl.mockClear();
    const key = 'uploads/media/42/0b0c3a52-6f7e-4a55-9a0e-3f1f5c3f1a11-photo.jpg';
    const res = await authed('/getDownloadUrl', { key });
    expect(res.body).toEqual({ error: false, downloadUrl: 'https://mock-s3-url.test/signed' });
    expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(GetObjectCommand, { Bucket: BUCKET, Key: key }, 300));
    expect(s3Mocks.headObject).not.toHaveBeenCalled();
  });
});
