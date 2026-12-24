'use strict';

// Helpers for writing logs that can't leak secrets or personal data.
//
// Logs go to stdout/stderr, then to `docker compose logs` and whatever ships them on (CloudWatch).
// Treat them as readable by anyone with infra access: never log tokens, secrets, OTPs, `scode`,
// passwords, phone numbers, message bodies, raw request bodies, JWT payloads or full URLs.

// A path segment this long and token-shaped is a secret, an FCM token, a JWT or a purchase token.
const TOKEN_LIKE = /^[A-Za-z0-9._~%:+=-]{24,}$/;

// The request path without its query string, with token-like segments masked.
function safePath(url) {
	const path = String(url || '').split('?')[0];
	return path.split('/').map(s => (TOKEN_LIKE.test(s) ? '[redacted]' : s)).join('/');
}

// mysql2 errors carry sqlState/sqlMessage. Knex prefixes their message with the SQL and its
// bound values (phones, codes, tokens), and sqlMessage can echo a value (ER_DUP_ENTRY).
function isDbError(err) {
	return Boolean(err && (err.sqlState || err.sqlMessage));
}

// A one-line description of an error that's safe to log.
function errSummary(err) {
	if (!err) return 'unknown error';
	if (isDbError(err)) return `db error ${err.code || err.errno || ''}`.trim();
	return err.message || err.code || String(err);
}

module.exports = { safePath, isDbError, errSummary };
