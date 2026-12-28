'use strict'

let crypto = require('crypto');
let knex = require('../db/knex');
let { PutObjectCommand } = require('@aws-sdk/client-s3');
let { s3, BUCKET, GIFT_IMAGE_PREFIX, GIFT_IMAGE_NAME_RE } = require('../utils/s3');
let { KINDS, normalizeReward, normalizeMoreOffer, parseJson } = require('../utils/giftCatalog');

// Admin setup of the gift catalog the game section shows (tasksgift.getGiftTasks lists enabled
// gifttasks by priority; redeemGiftTask spends the gifttaskdetails jewels), and of the Game
// tab's new kinds (currency, story_card, ai_credit; controllers/gifts.js). Legacy product gifts:
// cash gifts pay out through wallet.js, which is slated for removal, so existing cash gifts can
// only be enabled/disabled here. Gifts are never deleted - gifttaskusers references them.

let admingifts = module.exports;

const MAX_QTY = 100000;
const MAX_PLUS_LEVEL = 1000;
const MAX_PRIORITY = 100000;
const MAX_JEWEL_COUNT = 100000;
const MAX_PRODUCT_VALUE = 10000000;
const MAX_MIN_LEVEL = 1000;
const MAX_WEEKLY_CAP = 1000;

// jeweltype 2 ("referred user") is a referral marker, not a jewel players collect, so it
// can't be a gift requirement. Diamonds (0) and coins (1) live in the jewels table like the
// collectible j3..j17, so redeemGiftTask can spend them.
const NON_GIFT_JEWELTYPES = [2];

// Uploadable gift image types -> file extension (routes/admin.js caps the size).
const GIFT_IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

// Columns returned to the admin app and written by create/update.
const GIFT_COLUMNS = ['id', 'priority', 'enabled', 'cash', 'productname', 'productdetail', 'product_pic',
  'productlinks', 'money', 'product_value', 'total_qty', 'current_qty', 'plus_level', 'created_at',
  'kind', 'min_level', 'reward', 'about', 'repeatable', 'weekly_cap', 'more_offer'];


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
  if (typeof body.enabled !== 'boolean')
    return { message: 'enabled must be a boolean' };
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
      enabled: body.enabled,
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
    enabled: body.enabled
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

  let [gifts, details, won] = await Promise.all([giftQuery, detailQuery, wonQuery]);

  let byGift = {};
  for (let d of details)
    (byGift[d.gifttask_id] = byGift[d.gifttask_id] || []).push({ jeweltype_id: d.jeweltype_id, name: d.name, count: d.count });
  let wonByGift = {};
  for (let w of won)
    wonByGift[w.gifttask_id] = w.won;

  return gifts.map(g => ({ ...toApi(g, byGift[g.id]), won: wonByGift[g.id] || 0 }));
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
      let [id] = await trx('gifttasks').insert({ ...gift, cash: false, money: 0 });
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

        await trx('gifttasks').where({ id }).update({ enabled: req.body.enabled });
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
