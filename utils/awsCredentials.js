'use strict'

// Static keys for an AWS SDK v3 client, or undefined when either is unset so the
// client falls back to the SDK's default credential chain. SDK v2 behaved the
// same way when given an undefined key, and v3 would otherwise fail on
// { accessKeyId: undefined }.
function staticCredentials(accessKeyId, secretAccessKey) {
	return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined;
}

module.exports = { staticCredentials };
