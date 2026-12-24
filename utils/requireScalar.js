'use strict';

// Route middleware: rejects a request with 400 when any of the named fields, in the JSON/form
// body or the query string, is an object or an array instead of a plain string/number/boolean.
//
// Handlers pass these values straight into knex where() clauses. Knex >= 2.4 throws on an
// object or array there (older versions turned {"phone": {"x": 1}} into SQL that matched
// unintended rows, GHSA-4jv9-3563-23j3); this turns that into a clean 400 instead of a 500,
// and keeps the check in place should a value reach a query knex does not guard.
//
//   router.post('/downloadContact', auth, requireScalar('id'), controller.contacts.downloadContact);
module.exports = function requireScalar(...fields) {
	return function requireScalarFields(req, res, next) {
		for (const source of [req.body, req.query]) {
			if (!source || typeof source !== 'object' || Buffer.isBuffer(source))
				continue;
			for (const field of fields) {
				const value = source[field];
				if (value !== null && typeof value === 'object')
					return res.status(400).json({ error: true, message: 'Invalid ' + field });
			}
		}
		next();
	};
};
