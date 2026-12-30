'use strict'

let crypto = require('crypto');
let knex = require('../db/knex');
let { PutObjectCommand } = require('@aws-sdk/client-s3');
let { s3, BUCKET, GIFT_IMAGE_PREFIX, GIFT_IMAGE_NAME_RE } = require('../utils/s3');
let { KINDS, NEW_KINDS, normalizeReward, normalizeMoreOffer, parseJson } = require('../utils/giftCatalog');
let { isTestPhone } = require('../utils/testAccounts');
let gifts = require('./gifts');

// Admin setup of the gift catalog the game section shows (tasksgift.getGiftTasks lists enabled
// gifttasks by priority; redeemGiftTask spends the gifttaskdetails jewels), and of the Game
// tab's new kinds (currency, story_card, ai_credit; controllers/gifts.js). Legacy product gifts:
// cash gifts pay out through wallet.js, which is slated for removal, so existing cash gifts can
// only be enabled/disabled here. Gifts are never deleted - gifttaskusers references them.
//
// Status (CLAUDE.md "Game tab gifts"): a new-kind gift is created as a draft nobody sees, moves
// to testing (only its gift_testers, all test accounts, see and win it), then live, and can be
// disabled. `enabled` mirrors status === 'live'. Product gifts are only live or disabled.

let admingifts = module.exports;

const MAX_QTY = 100000;
const MAX_PLUS_LEVEL = 1000;
const MAX_PRIORITY = 100000;
const MAX_JEWEL_COUNT = 100000;
const MAX_PRODUCT_VALUE = 10000000;
const MAX_MIN_LEVEL = 1000;
const MAX_WEEKLY_CAP = 1000;
const MAX_TESTERS = 20;
const STATUSES = ['draft', 'testing', 'live', 'disabled'];
const PHYSICAL_STATUSES = ['live', 'disabled'];

// jeweltype 2 ("referred user") is a referral marker, not a jewel players collect, so it
// can't be a gift requirement. Diamonds (0) and coins (1) live in the jewels table like the
// collectible j3..j17, so redeemGiftTask can spend them.
const NON_GIFT_JEWELTYPES = [2];

// Uploadable gift image types -> file extension (routes/admin.js caps the size).
const GIFT_IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

// Columns returned to the admin app and written by create/update.
const GIFT_COLUMNS = ['id', 'priority', 'enabled', 'cash', 'productname', 'productdetail', 'product_pic',
  'productlinks', 'money', 'product_value', 'total_qty', 'current_qty', 'plus_level', 'created_at',
  'kind', 'status', 'min_level', 'reward', 'about', 'repeatable', 'weekly_cap', 'more_offer'];


function badRequest(res, message) {
  return res.status(400).json({ error: true, message });
}

function parseGiftId(req) {
  let id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function isIntIn(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}

// An https image URL, or a /giftimage/ URL from uploadGiftImage (http only
// when the API itself runs on plain http, i.e. locally).
function isValidPicUrl(url) {
  if (url.protocol === 'https:')
    return true;
  let parts = url.pathname.split('/');
  return url.protocol === 'http:' && parts.length === 3 && parts[1] === 'giftimage' && GIFT_IMAGE_NAME_RE.test(parts[2]);
}

function optionalText(v, max, field) {
  if (v === undefined || v === null || v === '')
    return { value: null };
  if (typeof v !== 'string' || v.length > max)
    return { message: `${field} must be a string of at most ${max} characters` };
  return { value: v.trim() || null };
}

// Returns { gift, jewels } ready to write, or { message } on the first invalid field.
// Jeweltype existence is checked separately (needs the DB).
function normalizeGift(body) {
  body = body || {};
  let kind = body.kind === undefined ? 'physical' : body.kind;
  if (!KINDS.includes(kind))
    return { message: `kind must be one of ${KINDS.join(', ')}` };
  let result = kind === 'physical' ? normalizePhysical(body) : normalizeNewKind(kind, body);
  if (result.message) return result;
  let jewelsResult = normalizeJewels(body.jewels);
  if (jewelsResult.message) return jewelsResult;
  return { gift: { ...result.gift, kind }, jewels: jewelsResult.jewels };
}

function defaultName(kind, reward) {
  if (kind === 'currency')
    return `${reward.amount} ${reward.currency === 'diamond' ? 'diamonds' : 'coins'}`;
  return reward.name;
}

// currency / story_card / ai_credit: a fixed min_level, a reward, unlimited stock unless set.
function normalizeNewKind(kind, body) {
  let { reward, message } = normalizeReward(kind, body.reward);
  if (message) return { message };

  let productname = typeof body.productname === 'string' && body.productname.trim() ? body.productname.trim() : defaultName(kind, reward);
  if (productname.length > 255)
    return { message: 'productname must be at most 255 characters' };

  let pic = null;
  if (body.product_pic !== undefined && body.product_pic !== null && body.product_pic !== '') {
    let url = null;
    try { url = new URL(body.product_pic); } catch (e) { /* invalid */ }
    if (typeof body.product_pic !== 'string' || !url || !isValidPicUrl(url) || body.product_pic.length > 255)
      return { message: 'product_pic must be an https URL (at most 255 characters)' };
    pic = body.product_pic;
  }

  let about = optionalText(body.about, 1500, 'about');
  if (about.message) return about;
  let more = normalizeMoreOffer(body.more_offer);
  if (more.message) return more;

  if (!isIntIn(body.min_level, 0, MAX_MIN_LEVEL))
    return { message: `min_level must be an integer from 0 to ${MAX_MIN_LEVEL}` };
  if (!isIntIn(body.priority, 0, MAX_PRIORITY))
    return { message: `priority must be an integer from 0 to ${MAX_PRIORITY}` };
  // Visibility is the status (PUT /gifts/:id/status), never set by a create or full replace.
  let repeatable = body.repeatable === undefined ? true : body.repeatable;
  if (typeof repeatable !== 'boolean')
    return { message: 'repeatable must be a boolean' };
  let weeklyCap = body.weekly_cap === undefined ? null : body.weekly_cap;
  if (weeklyCap !== null && !isIntIn(weeklyCap, 1, MAX_WEEKLY_CAP))
    return { message: `weekly_cap must be null or an integer from 1 to ${MAX_WEEKLY_CAP}` };

  // Stock: both null (unlimited) or both set.
  let total = body.total_qty === undefined ? null : body.total_qty;
  let current = body.current_qty === undefined ? null : body.current_qty;
  if ((total === null) !== (current === null))
    return { message: 'total_qty and current_qty must both be set, or both null for unlimited' };
  if (total !== null && (!isIntIn(total, 1, MAX_QTY) || !isIntIn(current, 0, total)))
    return { message: `total_qty must be from 1 to ${MAX_QTY} and current_qty from 0 to total_qty` };

  return {
    gift: {
      productname,
      product_pic: pic,
      productdetail: null,
      productlinks: null,
      product_value: null,
      plus_level: null,
      priority: body.priority,
      min_level: body.min_level,
      reward: JSON.stringify(reward),
      about: about.value,
      repeatable,
      weekly_cap: weeklyCap,
      more_offer: more.value === null ? null : JSON.stringify(more.value),
      total_qty: total,
      current_qty: current
    }
  };
}

function normalizeJewels(list) {
  // A redeem finds nothing to check (old redeemGiftTask rejects as "Invalid Task") without requirements.
  if (!Array.isArray(list) || list.length === 0)
    return { message: 'jewels must be a non-empty array' };
  let seen = new Set();
  let jewels = [];
  for (let i = 0; i < list.length; i++) {
    let j = list[i] || {};
    if (!Number.isInteger(j.jeweltype_id) || j.jeweltype_id < 0)
      return { message: `jewels[${i}].jeweltype_id must be a non-negative integer` };
    if (!isIntIn(j.count, 1, MAX_JEWEL_COUNT))
      return { message: `jewels[${i}].count must be an integer from 1 to ${MAX_JEWEL_COUNT}` };
    if (seen.has(j.jeweltype_id))
      return { message: `jewels[${i}].jeweltype_id ${j.jeweltype_id} is listed twice` };
    seen.add(j.jeweltype_id);
    jewels.push({ jeweltype_id: j.jeweltype_id, count: j.count });
  }
  return { jewels };
}

function normalizePhysical(body) {

  let productname = typeof body.productname === 'string' ? body.productname.trim() : '';
  if (!productname || productname.length > 255)
    return { message: 'productname is required (at most 255 characters)' };

  let pic = typeof body.product_pic === 'string' ? body.product_pic.trim() : '';
  let url = null;
  try { url = new URL(pic); } catch (e) { /* invalid */ }
  if (!url || !isValidPicUrl(url) || pic.length > 255)
    return { message: 'product_pic must be an https URL (at most 255 characters)' };

  let detail = optionalText(body.productdetail, 1500, 'productdetail');
  if (detail.message) return detail;
  let links = optionalText(body.productlinks, 1000, 'productlinks');
  if (links.message) return links;

  // Optional rupee amount, up to 2 decimals (decimal(10,2) column).
  let productValue = body.product_value;
  if (productValue === undefined || productValue === '')
    productValue = null;
  if (productValue !== null && (typeof productValue !== 'number' || !Number.isFinite(productValue) || productValue < 0 ||
    productValue > MAX_PRODUCT_VALUE || Math.abs(Math.round(productValue * 100) - productValue * 100) > 1e-6))
    return { message: `product_value must be a number from 0 to ${MAX_PRODUCT_VALUE} with at most 2 decimals` };

  if (!isIntIn(body.priority, 0, MAX_PRIORITY))
    return { message: `priority must be an integer from 0 to ${MAX_PRIORITY}` };
  if (!isIntIn(body.plus_level, 0, MAX_PLUS_LEVEL))
    return { message: `plus_level must be an integer from 0 to ${MAX_PLUS_LEVEL}` };
  if (!isIntIn(body.total_qty, 1, MAX_QTY))
    return { message: `total_qty must be an integer from 1 to ${MAX_QTY}` };
  if (!isIntIn(body.current_qty, 0, body.total_qty))
    return { message: 'current_qty must be an integer from 0 to total_qty' };
  if (typeof body.enabled !== 'boolean')
    return { message: 'enabled must be a boolean' };

  let gift = {
    productname,
    product_pic: pic,
    productdetail: detail.value,
    productlinks: links.value,
    product_value: productValue,
    priority: body.priority,
    plus_level: body.plus_level,
    total_qty: body.total_qty,
    current_qty: body.current_qty,
    enabled: body.enabled,
    status: body.enabled ? 'live' : 'disabled'
  };
  return { gift };
}

async function findMissingJeweltypes(jewels) {
  let ids = jewels.map(j => j.jeweltype_id);
  let found = await knex('jeweltype').whereIn('id', ids).whereNotIn('id', NON_GIFT_JEWELTYPES).pluck('id');
  return ids.filter(id => !found.includes(id));
}

function toApi(row, jewels) {
  return {
    ...row,
    enabled: !!row.enabled,
    cash: !!row.cash,
    money: Number(row.money || 0),
    product_value: row.product_value === null ? null : Number(row.product_value),
    repeatable: !!row.repeatable,
    reward: parseJson(row.reward),
    more_offer: parseJson(row.more_offer),
    jewels: jewels || []
  };
}

// Loads gifts (all, or the given ids) with their jewel requirements and how many were won.
async function loadGifts(trx, ids) {
  let giftQuery = trx('gifttasks').select(GIFT_COLUMNS.map(c => `gifttasks.${c}`))
    .orderBy([{ column: 'priority' }, { column: 'id' }]);
  let detailQuery = trx('gifttaskdetails')
    .join('jeweltype', 'gifttaskdetails.jeweltype_id', '=', 'jeweltype.id')
    .orderBy('gifttaskdetails.id')
    .select('gifttaskdetails.gifttask_id', 'gifttaskdetails.jeweltype_id', 'jeweltype.name', 'gifttaskdetails.count');
  let wonQuery = trx('gifttaskusers').where({ done: true }).groupBy('gifttask_id')
    .select('gifttask_id', knex.raw('CAST(COUNT(*) AS SIGNED) as won'));
  if (ids) {
    giftQuery.whereIn('id', ids);
    detailQuery.whereIn('gifttaskdetails.gifttask_id', ids);
    wonQuery.whereIn('gifttask_id', ids);
  }

  // New kinds count wins in gift_redemptions, split into test-account wins and the rest.
  let redemptionQuery = trx('gift_redemptions').join('jcusers', 'gift_redemptions.user_id', '=', 'jcusers.id')
    .groupBy('gift_redemptions.gift_id', 'jcusers.phone')
    .select('gift_redemptions.gift_id', 'jcusers.phone',
      knex.raw('CAST(COUNT(*) AS SIGNED) as total'),
      knex.raw('CAST(SUM(gift_redemptions.created_at >= NOW() - INTERVAL 7 DAY) AS SIGNED) as week'));
  let testerQuery = trx('gift_testers').groupBy('gift_id').select('gift_id', knex.raw('CAST(COUNT(*) AS SIGNED) as n'));
  if (ids) {
    redemptionQuery.whereIn('gift_redemptions.gift_id', ids);
    testerQuery.whereIn('gift_id', ids);
  }

  let [gifts, details, won, redemptions, testers] = await Promise.all([giftQuery, detailQuery, wonQuery, redemptionQuery, testerQuery]);

  let byGift = {};
  for (let d of details)
    (byGift[d.gifttask_id] = byGift[d.gifttask_id] || []).push({ jeweltype_id: d.jeweltype_id, name: d.name, count: d.count });
  let wonByGift = {};
  for (let w of won)
    wonByGift[w.gifttask_id] = w.won;

  let winsByGift = {};
  for (let r of redemptions) {
    let w = winsByGift[r.gift_id] = winsByGift[r.gift_id] || { won: 0, won_week: 0, test_wins: 0 };
    w.won += Number(r.total);
    w.won_week += Number(r.week || 0);
    if (isTestPhone(r.phone)) w.test_wins += Number(r.total);
  }
  let testersByGift = {};
  for (let t of testers)
    testersByGift[t.gift_id] = Number(t.n);

  return gifts.map(g => {
    let base = toApi(g, byGift[g.id]);
    if (g.kind === 'physical')
      return { ...base, won: wonByGift[g.id] || 0, won_week: null, test_wins: 0, testers: 0 };
    return { ...base, won: 0, won_week: 0, test_wins: 0, ...winsByGift[g.id], testers: testersByGift[g.id] || 0 };
  });
}

// Thrown inside a write transaction to roll back and answer with `status`.
class GiftRejected extends Error {
  constructor(status, message, gift) {
    super(message);
    this.status = status;
    this.gift = gift;
  }
}

function sendRejected(res, err) {
  if (!(err instanceof GiftRejected))
    throw err;
  return res.status(err.status).json({ error: true, message: err.message, gift: err.gift });
}



admingifts.getJewelTypes = async function (req, res, next) {
  try {
    let jeweltypes = await knex('jeweltype').whereNotIn('id', NON_GIFT_JEWELTYPES).orderBy('id').select('id', 'name');
    return res.json({ error: false, jeweltypes });
  } catch (err) {
    next(err);
  }
};

admingifts.getGifts = async function (req, res, next) {
  try {
    return res.json({ error: false, gifts: await loadGifts(knex) });
  } catch (err) {
    next(err);
  }
};

// Body is the raw image (express.raw in routes/admin.js). Stores it in the
// uploads bucket and returns the stable URL to save as product_pic, served by
// uploads.getGiftImage. Images uploaded but never saved on a gift stay in S3.
admingifts.uploadGiftImage = async function (req, res, next) {
  try {
    let ext = GIFT_IMAGE_TYPES[req.get('Content-Type')];
    if (!ext)
      return badRequest(res, 'Image must be PNG, JPEG, WebP or GIF');
    if (!Buffer.isBuffer(req.body) || req.body.length === 0)
      return badRequest(res, 'Image is empty');

    let name = `${crypto.randomUUID()}.${ext}`;
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: GIFT_IMAGE_PREFIX + name,
      Body: req.body,
      ContentType: req.get('Content-Type')
    }));

    await knex('adminlogs').insert({ admin_id: req.user.id, action: 'gift_image_upload', payload: JSON.stringify({ name, bytes: req.body.length }) });
    return res.json({ error: false, url: `${req.protocol}://${req.get('host')}/giftimage/${name}` });
  } catch (err) {
    next(err);
  }
};

admingifts.createGift = async function (req, res, next) {
  try {
    let { gift, jewels, message } = normalizeGift(req.body);
    if (message)
      return badRequest(res, message);

    let missing = await findMissingJeweltypes(jewels);
    if (missing.length > 0)
      return badRequest(res, `Unknown or non-gift jeweltype_id: ${missing.join(', ')}`);

    let created = await knex.transaction(async trx => {
      let status = gift.status;
      if (gift.kind !== 'physical')
        status = req.body.status === 'testing' ? 'testing' : 'draft';
      let [id] = await trx('gifttasks').insert({ ...gift, status, enabled: status === 'live', cash: false, money: 0 });
      await trx('gifttaskdetails').insert(jewels.map(j => ({ ...j, gifttask_id: id })));
      let [after] = await loadGifts(trx, [id]);
      await trx('adminlogs').insert({ admin_id: req.user.id, action: 'gift_create', payload: JSON.stringify({ after }) });
      return after;
    });
    return res.json({ error: false, gift: created });
  } catch (err) {
    next(err);
  }
};

// Full replace of a product gift's fields and jewel requirements. `expected_current_qty` is
// required: redeemGiftTask decrements current_qty as players win, so a stale edit would
// otherwise silently restock gifts that were already handed out.
admingifts.updateGift = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');

    let { gift, jewels, message } = normalizeGift(req.body);
    if (message)
      return badRequest(res, message);
    // null for a gift with unlimited stock.
    let expected = req.body.expected_current_qty;
    if (!Number.isInteger(expected) && expected !== null)
      return badRequest(res, 'expected_current_qty must be an integer, or null for unlimited stock');

    let missing = await findMissingJeweltypes(jewels);
    if (missing.length > 0)
      return badRequest(res, `Unknown or non-gift jeweltype_id: ${missing.join(', ')}`);

    try {
      let updated = await knex.transaction(async trx => {
        let row = await trx('gifttasks').where({ id }).forUpdate().first('id', 'cash', 'current_qty', 'kind');
        if (!row)
          throw new GiftRejected(404, 'Gift not found');
        if (row.cash)
          throw new GiftRejected(400, 'Cash gifts can only be enabled or disabled');
        if (row.kind !== gift.kind)
          throw new GiftRejected(400, 'A gift\'s kind can\'t be changed');

        let [before] = await loadGifts(trx, [id]);
        if (row.current_qty !== expected)
          throw new GiftRejected(409, 'Gift quantity changed since it was loaded', before);

        await trx('gifttasks').where({ id }).update(gift);
        await trx('gifttaskdetails').where({ gifttask_id: id }).del();
        await trx('gifttaskdetails').insert(jewels.map(j => ({ ...j, gifttask_id: id })));
        let [after] = await loadGifts(trx, [id]);
        await trx('adminlogs').insert({ admin_id: req.user.id, action: 'gift_update', payload: JSON.stringify({ before, after }) });
        return after;
      });
      return res.json({ error: false, gift: updated });
    } catch (err) {
      return sendRejected(res, err);
    }
  } catch (err) {
    next(err);
  }
};

admingifts.setGiftEnabled = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');
    if (typeof req.body.enabled !== 'boolean')
      return badRequest(res, 'enabled must be a boolean');

    try {
      let updated = await knex.transaction(async trx => {
        let row = await trx('gifttasks').where({ id }).forUpdate().first('id', 'enabled');
        if (!row)
          throw new GiftRejected(404, 'Gift not found');

        await trx('gifttasks').where({ id }).update({ enabled: req.body.enabled, status: req.body.enabled ? 'live' : 'disabled' });
        let [after] = await loadGifts(trx, [id]);
        await trx('adminlogs').insert({
          admin_id: req.user.id,
          action: 'gift_enable',
          payload: JSON.stringify({ gift_id: id, before: !!row.enabled, after: req.body.enabled })
        });
        return after;
      });
      return res.json({ error: false, gift: updated });
    } catch (err) {
      return sendRejected(res, err);
    }
  } catch (err) {
    next(err);
  }
};

// PUT /admin/gifts/:id/status { status }: draft | testing | live | disabled (product gifts:
// live | disabled). Publishing is status live; unpublishing moves it back to testing.
admingifts.setGiftStatus = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');
    let status = req.body.status;
    if (!STATUSES.includes(status))
      return badRequest(res, `status must be one of ${STATUSES.join(', ')}`);

    try {
      let updated = await knex.transaction(async trx => {
        let row = await trx('gifttasks').where({ id }).forUpdate().first('id', 'kind', 'status');
        if (!row)
          throw new GiftRejected(404, 'Gift not found');
        if (row.kind === 'physical' && !PHYSICAL_STATUSES.includes(status))
          throw new GiftRejected(400, 'Product gifts can only be live or disabled');

        await trx('gifttasks').where({ id }).update({ status, enabled: status === 'live' });
        let [after] = await loadGifts(trx, [id]);
        await trx('adminlogs').insert({
          admin_id: req.user.id,
          action: 'gift_status',
          payload: JSON.stringify({ gift_id: id, before: row.status, after: status })
        });
        return after;
      });
      return res.json({ error: false, gift: updated });
    } catch (err) {
      return sendRejected(res, err);
    }
  } catch (err) {
    next(err);
  }
};

// PUT /admin/gifts/order { ids }: rewrites the listed gifts' priorities to 10, 20, ... in that
// order (lowest first in the app). Gifts not listed keep their priority.
admingifts.reorderGifts = async function (req, res, next) {
  try {
    let ids = req.body.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || ids.some(i => !Number.isInteger(i) || i <= 0))
      return badRequest(res, 'ids must be a non-empty array of gift ids');
    if (new Set(ids).size !== ids.length)
      return badRequest(res, 'Each gift id may appear only once');
    if ((ids.length + 1) * 10 > MAX_PRIORITY)
      return badRequest(res, 'Too many gifts to order');

    let found = await knex('gifttasks').whereIn('id', ids).pluck('id');
    let unknown = ids.filter(i => !found.includes(i));
    if (unknown.length > 0)
      return badRequest(res, `Unknown gift id: ${unknown.join(', ')}`);

    let list = await knex.transaction(async trx => {
      let before = await trx('gifttasks').whereIn('id', ids).forUpdate().select('id', 'priority');
      for (let i = 0; i < ids.length; i++)
        await trx('gifttasks').where({ id: ids[i] }).update({ priority: (i + 1) * 10 });
      await trx('adminlogs').insert({
        admin_id: req.user.id,
        action: 'gift_order',
        payload: JSON.stringify({ before, after: ids.map((gid, i) => ({ id: gid, priority: (i + 1) * 10 })) })
      });
      return loadGifts(trx);
    });
    return res.json({ error: false, gifts: list });
  } catch (err) {
    next(err);
  }
};

// What a tester holds that a gift touches: level, every jewel count, and the gift's reward
// (AI units left for its model, owned copies of its card, the currency balance).
async function testerState(userId, gift) {
  let reward = parseJson(gift.reward);
  let [score, jewels] = await Promise.all([
    knex('scores').where({ user_id: userId }).first('level'),
    knex('jewels').where({ user_id: userId }).orderBy('jeweltype_id').select('jeweltype_id', 'count')
  ]);
  let state = { level: score ? score.level : 0, jewels, reward: null };
  if (gift.kind === 'ai_credit' && reward) {
    let row = await knex('ai_credit_lots').where({ user_id: userId, model_key: reward.modelId })
      .where('expires_at', '>', knex.raw('NOW()'))
      .first(knex.raw('CAST(COALESCE(SUM(units_left), 0) AS SIGNED) as units'));
    // Lots count audio in seconds; report it in the gift's unit.
    let units = Number(row.units);
    state.reward = { modelId: reward.modelId, unit: reward.unit, amount: reward.unit === 'minutes' ? Math.floor(units / 60) : units };
  } else if (gift.kind === 'story_card' && reward) {
    let [owned, set] = await Promise.all([
      knex('user_cards').where({ user_id: userId, card_id: reward.cardId }).first(knex.raw('CAST(COUNT(*) AS SIGNED) as n')),
      knex('user_cards').where({ user_id: userId, set_id: reward.setId }).first(knex.raw('CAST(COUNT(DISTINCT card_id) AS SIGNED) as n'))
    ]);
    state.reward = { cardId: reward.cardId, owned: Number(owned.n), setOwnedCount: Number(set.n) };
  } else if (gift.kind === 'currency' && reward) {
    let type = reward.currency === 'diamond' ? 0 : 1;
    let j = jewels.find(r => r.jeweltype_id === type);
    state.reward = { currency: reward.currency, amount: j ? j.count : 0 };
  }
  return state;
}

async function loadTesters(gift) {
  let rows = await knex('gift_testers').join('jcusers', 'gift_testers.user_id', '=', 'jcusers.id')
    .where('gift_testers.gift_id', gift.id).orderBy('gift_testers.id')
    .select('jcusers.id as user_id', 'jcusers.phone', 'jcusers.name', 'gift_testers.created_at as added_at');
  return Promise.all(rows.map(async r => ({ ...r, state: await testerState(r.user_id, gift) })));
}

async function newKindGift(res, id) {
  let gift = await knex('gifttasks').where({ id }).first('id', 'kind', 'status', 'reward');
  if (!gift) {
    res.status(404).json({ error: true, message: 'Gift not found' });
    return null;
  }
  if (!NEW_KINDS.includes(gift.kind)) {
    badRequest(res, 'Only Game tab gifts (currency, story_card, ai_credit) can be tested');
    return null;
  }
  return gift;
}

// GET /admin/gifts/:id/testers: the test accounts that see the gift while it is testing.
admingifts.getTesters = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');
    let gift = await newKindGift(res, id);
    if (!gift) return;
    return res.json({ error: false, testers: await loadTesters(gift) });
  } catch (err) {
    next(err);
  }
};

// PUT /admin/gifts/:id/testers { user_ids }: replaces the list. Only test accounts
// (utils/testAccounts.js) can test a gift; anyone else is refused with 403.
admingifts.setTesters = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');
    let userIds = req.body.user_ids;
    if (!Array.isArray(userIds) || userIds.length > MAX_TESTERS || userIds.some(u => !Number.isInteger(u) || u <= 0))
      return badRequest(res, `user_ids must be an array of at most ${MAX_TESTERS} user ids`);
    if (new Set(userIds).size !== userIds.length)
      return badRequest(res, 'Each user id may appear only once');

    let gift = await newKindGift(res, id);
    if (!gift) return;

    let users = userIds.length ? await knex('jcusers').whereIn('id', userIds).select('id', 'phone') : [];
    let missing = userIds.filter(u => !users.some(r => r.id === u));
    if (missing.length > 0)
      return res.status(404).json({ error: true, message: `User not found: ${missing.join(', ')}` });
    let real = users.filter(u => !isTestPhone(u.phone)).map(u => u.id);
    if (real.length > 0)
      return res.status(403).json({ error: true, message: `Only test accounts can test a gift (not user ${real.join(', ')})` });

    await knex.transaction(async trx => {
      let before = await trx('gift_testers').where({ gift_id: id }).forUpdate().pluck('user_id');
      await trx('gift_testers').where({ gift_id: id }).del();
      if (userIds.length)
        await trx('gift_testers').insert(userIds.map(u => ({ gift_id: id, user_id: u, added_by: req.user.id })));
      await trx('adminlogs').insert({
        admin_id: req.user.id,
        action: 'gift_testers',
        payload: JSON.stringify({ gift_id: id, before, after: userIds })
      });
    });
    return res.json({ error: false, testers: await loadTesters(gift) });
  } catch (err) {
    next(err);
  }
};

// POST /admin/gifts/:id/testRedeem { user_id, request_id }: wins the gift for a test account
// exactly as POST /gifts/redeem would (same checks, same spend and credit), also while it is a
// draft or testing. Answers what the tester held before and after, and the result or its error
// code. A retried request_id replays like the app's redeem.
admingifts.testRedeem = async function (req, res, next) {
  try {
    let id = parseGiftId(req);
    if (!id)
      return badRequest(res, 'Invalid gift id');
    let userId = req.body.user_id;
    if (!Number.isInteger(userId) || userId <= 0)
      return badRequest(res, 'user_id must be a positive integer');

    let gift = await newKindGift(res, id);
    if (!gift) return;
    let user = await knex('jcusers').where({ id: userId }).first('id', 'phone');
    if (!user)
      return res.status(404).json({ error: true, message: 'User not found' });
    if (!isTestPhone(user.phone))
      return res.status(403).json({ error: true, message: 'Gifts can only be test redeemed on test accounts' });

    let before = await testerState(userId, gift);
    let result;
    try {
      let { replay } = await gifts.redeemGift(userId, id, req.body.request_id, { asAdmin: true });
      result = { ok: true, replay };
    } catch (err) {
      if (!(err instanceof gifts.Rejected))
        throw err;
      result = { ok: false, status: err.status, code: err.code, message: err.message };
    }
    let after = await testerState(userId, gift);

    await knex('adminlogs').insert({
      admin_id: req.user.id,
      action: 'gift_test_redeem',
      target_user_id: userId,
      payload: JSON.stringify({ gift_id: id, status: gift.status, request_id: req.body.request_id, result })
    });
    let [row] = await loadGifts(knex, [id]);
    return res.json({ error: false, result, before, after, gift: row });
  } catch (err) {
    next(err);
  }
};
