'use strict'

let knex = require('../db/knex');
let processDeletion = require('../utils/processDeletion');

// Admin side of account deletion: list the requests submitted via the public form
// (controllers/legal.js) and execute one (utils/processDeletion.js).
let admindeletions = module.exports;

admindeletions.listDeletionRequests = async function (req, res, next) {
  try {
    let status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    let rows = await knex('deletion_requests').where({ status }).orderBy('created_at', 'asc').limit(200);
    // Show which requests match a live account, so the admin can spot typos/non-users.
    let phones = rows.map((r) => r.phone);
    let users = phones.length ? await knex('jcusers').whereIn('phone', phones).select('id', 'phone', 'name') : [];
    let byPhone = new Map(users.map((u) => [String(u.phone), u]));
    return res.json({
      error: false,
      requests: rows.map((r) => ({ ...r, account: byPhone.get(String(r.phone)) || null }))
    });
  } catch (err) {
    next(err);
  }
};

admindeletions.processDeletionRequest = async function (req, res, next) {
  try {
    let id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0)
      return res.status(400).json({ error: true, message: 'Invalid id' });
    let result = await processDeletion(id, { adminId: req.user.id });
    return res.json({ error: false, ...result });
  } catch (err) {
    if (err.status === 404 || err.status === 409)
      return res.status(err.status).json({ error: true, message: err.message });
    // MongooseIM failures: nothing was deleted, safe to retry.
    return res.status(502).json({ error: true, message: err.message });
  }
};

admindeletions.rejectDeletionRequest = async function (req, res, next) {
  try {
    let id = Number(req.params.id);
    let updated = await knex('deletion_requests').where({ id, status: 'pending' })
      .update({ status: 'rejected', processed_at: knex.fn.now() });
    if (!updated)
      return res.status(404).json({ error: true, message: 'No pending request with that id' });
    await knex('adminlogs').insert({ admin_id: req.user.id, action: 'deletion_rejected', payload: JSON.stringify({ requestId: id }) });
    return res.json({ error: false });
  } catch (err) {
    next(err);
  }
};
