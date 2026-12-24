'use strict';

// Checks the real AWS SDK v3 (every other test file uses __mocks__/@aws-sdk/*) where its
// behaviour matters to controllers/uploads.js. Nothing here reaches AWS: signing is local,
// and the HEAD errors come from a local HTTP server.

jest.unmock('@aws-sdk/client-s3');
jest.unmock('@aws-sdk/s3-request-presigner');

const http = require('http');
const { S3Client, HeadObjectCommand, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const FAKE_KEYS = { AWS_ACCESS_KEY_ID: 'AKIATESTONLY', AWS_SECRET_ACCESS_KEY: 'test-only-secret', AWS_REGION: 'ap-south-2' };

function loadS3Client() {
  const saved = {};
  for (const k of Object.keys(FAKE_KEYS)) { saved[k] = process.env[k]; process.env[k] = FAKE_KEYS[k]; }
  try {
    let client;
    jest.isolateModules(() => { client = require('../utils/s3').s3; });
    return client;
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

describe("utils/s3's client signs URLs the way the app uploads and downloads", () => {
  const s3 = loadS3Client();

  test('a presigned PUT carries no body checksum, signs only host, and expires as asked', async () => {
    const url = new URL(await getSignedUrl(s3,
      new PutObjectCommand({ Bucket: 'jewelchat-uploads-prod', Key: 'uploads/media/1/x.jpg', ContentType: 'image/jpeg' }),
      { expiresIn: 300 }));

    expect(url.hostname).toBe('jewelchat-uploads-prod.s3.ap-south-2.amazonaws.com');
    expect(url.pathname).toBe('/uploads/media/1/x.jpg');
    const params = [...url.searchParams.keys()].map(k => k.toLowerCase());
    // SDK v3's default would sign the CRC32 of an empty body here, and S3 would reject the upload.
    expect(params.filter(k => k.includes('checksum'))).toEqual([]);
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^AKIATESTONLY\/\d{8}\/ap-south-2\/s3\/aws4_request$/);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
  });

  test('a presigned GET expires as asked', async () => {
    const url = new URL(await getSignedUrl(s3,
      new GetObjectCommand({ Bucket: 'jewelchat-uploads-prod', Key: 'uploads/gifts/a.png' }), { expiresIn: 3600 }));
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
  });
});

describe('HEAD errors have no body, so SDK v3 names them only by status', () => {
  let server, client;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.statusCode = Number(req.url.split('/').pop());
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = new S3Client({
      region: 'ap-south-2',
      credentials: { accessKeyId: 'AKIATESTONLY', secretAccessKey: 'test-only-secret' },
      endpoint: `http://127.0.0.1:${server.address().port}`,
      forcePathStyle: true,
      maxAttempts: 1
    });
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  const head = status => client.send(new HeadObjectCommand({ Bucket: 'b', Key: String(status) }));

  // The shapes test/uploads.test.js's headError() mocks.
  test.each([
    [403, 'Unknown'],
    [404, 'NotFound'],
    [500, 'Unknown']
  ])('%i rejects as %s with $metadata.httpStatusCode', async (status, name) => {
    const err = await head(status).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe(name);
    expect(err.$metadata.httpStatusCode).toBe(status);
  });
});
