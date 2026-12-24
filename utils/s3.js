'use strict'

let { S3Client } = require('@aws-sdk/client-s3');
let { staticCredentials } = require('./awsCredentials');

// Explicit, self-contained client: its region and credentials are set here and
// shared with no other AWS client (Cognito in controllers/registration.js uses
// different credentials and a different region).
//
// requestChecksumCalculation: by default SDK v3 adds a CRC32 of the body to
// every PutObject, and a presigned PUT then carries the checksum of an empty
// body in its query string, so S3 rejects the app's real upload. WHEN_REQUIRED
// keeps the URLs as SDK v2 made them. (SDK v3 always signs with SigV4, which
// ap-south-2 requires.)
let s3 = new S3Client({
	region: process.env.AWS_REGION,
	credentials: staticCredentials(process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY),
	requestChecksumCalculation: 'WHEN_REQUIRED'
});

// Every key must stay under uploads/ - that's the only prefix the uploader
// IAM user and nodeapp-runtime-role may write (ChatServerConf infra/iam/roles.tf).
const BUCKET = 'jewelchat-uploads-prod';

// Gift product images (admingifts.uploadGiftImage, served by
// uploads.getGiftImage). User ids are numeric, so this prefix can't collide
// with a user's uploads/<id>/ folder.
const GIFT_IMAGE_PREFIX = 'uploads/gifts/';
const GIFT_IMAGE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;

module.exports = { s3, BUCKET, GIFT_IMAGE_PREFIX, GIFT_IMAGE_NAME_RE };
