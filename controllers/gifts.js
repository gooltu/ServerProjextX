'use strict'

let knex = require('../db/knex');
let { NEW_KINDS, JEWELTYPE_BY_CURRENCY, isGiftAvailable, aiGrantUnits, parseJson } = require('../utils/giftCatalog');
let aiCredits = require('../utils/aiCredits');

// The Game tab's gifts (CLAUDE.md "Game tab gifts"): GET /gifts/catalog lists every new-kind
// gift the caller can see with its requirements and the caller's progress, POST /gifts/redeem
// wins one. A player sees live gifts, plus testing gifts that name them in gift_testers.
// The legacy weekly product gifts stay on controllers/tasksgift.js for old apps.

let gifts = module.exports;

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const WEEK_SQL = 'NOW() - INTERVAL 7 DAY';

class Rejected extends Error {
	constructor(status, code, message) {
		super(message || code);
		this.status = status;
		this.code = code;
	}
}

async function getBalances(userId, db) {
	let rows = await db('jewels').where({ user_id: userId }).select('jeweltype_id', 'count');
	let jewels = rows.map(r => ({ jeweltype_id: r.jeweltype_id, count: r.count }));
	let byType = new Map(rows.map(r => [r.jeweltype_id, r.count]));
	return { diamonds: byType.get(0) || 0, coins: byType.get(1) || 0, jewels };
}

async function cardProgress(userId, db) {
	let [owned, sets] = await Promise.all([
		db('user_cards').where({ user_id: userId }).groupBy('card_id')
			.select('card_id', knex.raw('CAST(COUNT(*) AS SIGNED) as n')),
		db('user_cards').where({ user_id: userId }).groupBy('set_id')
			.select('set_id', knex.raw('CAST(COUNT(DISTINCT card_id) AS SIGNED) as n'))
	]);
	return {
		ownedByCard: new Map(owned.map(r => [r.card_id, Number(r.n)])),
		ownedBySet: new Map(sets.map(r => [r.set_id, Number(r.n)]))
	};
}

// New-kind gifts `userId` can see: live ones, and testing ones they test.
function visibleTo(db, userId) {
	return db('gifttasks').whereIn('kind', NEW_KINDS).where(q => q
		.where({ enabled: true, status: 'live' })
		.orWhere(t => t.where({ status: 'testing' })
			.whereIn('id', knex('gift_testers').where({ user_id: userId }).select('gift_id'))));
}

function toApp(g, requirements, wins, progress) {
	let reward = parseJson(g.reward);
	let out = {
		id: g.id,
		kind: g.kind,
		name: g.productname,
		priority: g.priority || 0,
		minLevel: g.min_level || 0,
		requirements: requirements || [],
		about: g.about || null,
		repeatable: !!g.repeatable,
		available: isGiftAvailable(g.kind, reward),
		inStock: g.current_qty === null || g.current_qty > 0,
		// Stock left and stock ever, both null for an unlimited gift.
		quantityLeft: g.current_qty === null ? null : Math.max(0, g.current_qty),
		totalQuantity: g.current_qty === null ? null : g.total_qty,
		weeklyCap: g.weekly_cap || null,
		winsThisWeek: wins.week,
		wins: wins.total,
		reward
	};
	// Only testers see a testing gift; the app may badge it.
	if (g.status === 'testing')
		out.testing = true;
	if (g.kind === 'story_card' && reward) {
		out.owned = progress.ownedByCard.get(reward.cardId) || 0;
		out.setOwnedCount = progress.ownedBySet.get(reward.setId) || 0;
	}
	return out;
}

gifts.getCatalog = async function (req, res, next) {
	try {
		let userId = req.user.id;
		let rows = await visibleTo(knex, userId)
			.orderBy([{ column: 'priority' }, { column: 'id' }]).select();
		let ids = rows.map(r => r.id);

		let [details, wins, progress] = await Promise.all([
			knex('gifttaskdetails').whereIn('gifttask_id', ids).orderBy('id').select('gifttask_id', 'jeweltype_id', 'count'),
			knex('gift_redemptions').where({ user_id: userId }).whereIn('gift_id', ids).groupBy('gift_id')
				.select('gift_id',
					knex.raw('CAST(COUNT(*) AS SIGNED) as total'),
					knex.raw(`CAST(SUM(created_at >= ${WEEK_SQL}) AS SIGNED) as week`)),
			cardProgress(userId, knex)
		]);

		let reqsByGift = {};
		for (let d of details)
			(reqsByGift[d.gifttask_id] = reqsByGift[d.gifttask_id] || []).push({ jeweltypeId: d.jeweltype_id, count: d.count });
		let winsByGift = {};
		for (let w of wins)
			winsByGift[w.gift_id] = { total: Number(w.total), week: Number(w.week || 0) };

		let list = rows
			.map(g => toApp(g, reqsByGift[g.id], winsByGift[g.id] || { total: 0, week: 0 }, progress))
			.filter(g => g.reward);
		return res.json({ error: false, gifts: list });
	} catch (err) {
		next(err);
	}
};

async function respond(res, userId, gift, replay) {
	let balances = await getBalances(userId, knex);
	let body = { error: false, giftId: gift.id, replay: !!replay, ...balances };
	let reward = parseJson(gift.reward);
	if (gift.kind === 'story_card' && reward) {
		let progress = await cardProgress(userId, knex);
		body.owned = progress.ownedByCard.get(reward.cardId) || 0;
		body.setOwnedCount = progress.ownedBySet.get(reward.setId) || 0;
	}
	return res.json(body);
}

async function credit(trx, userId, gift, reward, requestId) {
	if (gift.kind === 'currency') {
		let jeweltype_id = JEWELTYPE_BY_CURRENCY[reward.currency];
		let n = await trx('jewels').where({ user_id: userId, jeweltype_id })
			.increment({ count: reward.amount, total_count: reward.amount });
		if (!n) await trx('jewels').insert({ user_id: userId, jeweltype_id, count: reward.amount, total_count: reward.amount });
		await trx(jeweltype_id === 0 ? 'diamondlog' : 'coinlog')
			.insert({ user_id: userId, count: reward.amount, logtext: `Gift ${gift.id} won` });
	} else if (gift.kind === 'story_card') {
		await trx('user_cards').insert({ user_id: userId, card_id: reward.cardId, set_id: reward.setId, gift_id: gift.id });
	} else if (gift.kind === 'ai_credit') {
		// Only aiCredits writes the AI tables. The lot is keyed by this redemption, so it is
		// granted once even if the redeem is retried.
		await aiCredits.grant(trx, userId, {
			modelKey: reward.modelId,
			units: aiGrantUnits(reward),
			validDays: reward.validDays,
			source: 'gift',
			sourceRef: `gift:${gift.id}:${userId}:${requestId}`
		});
	} else {
		throw new Rejected(409, 'not_available');
	}
}

function badInput(message) {
	return new Rejected(400, 'bad_input', message);
}

// Wins `giftId` for `userId` once per `requestId`. Resolves { gift, replay }; throws Rejected
// (status, code) when the gift can't be won. Players may win live gifts and testing gifts they
// test; an admin test redeem (`asAdmin`, a test account only) also draft and testing gifts.
gifts.redeemGift = async function (userId, giftId, requestId, { asAdmin = false } = {}) {
	if (!Number.isInteger(giftId) || giftId <= 0)
		throw badInput('giftId must be a positive integer');
	if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))
		throw badInput('requestId must be 8-64 letters, digits, _ or -');

	let replayOf = async () => {
		let prior = await knex('gift_redemptions').where({ user_id: userId, request_id: requestId }).first('gift_id');
		if (!prior) return null;
		if (prior.gift_id !== giftId)
			throw new Rejected(409, 'request_reused', 'requestId was already used for another gift');
		return knex('gifttasks').where({ id: giftId }).first();
	};

	try {
		let prior = await replayOf();
		if (prior)
			return { gift: prior, replay: true };

		let gift = await knex.transaction(async trx => {
			let g = await trx('gifttasks').where({ id: giftId }).forUpdate().first();
			let visible = false;
			if (g && NEW_KINDS.includes(g.kind)) {
				if (asAdmin)
					visible = g.status !== 'disabled';
				else if (g.status === 'live')
					visible = !!g.enabled;
				else if (g.status === 'testing')
					visible = !!(await trx('gift_testers').where({ gift_id: g.id, user_id: userId }).first('id'));
			}
			if (!visible)
				throw new Rejected(404, 'not_found', 'Gift not found');
			let reward = parseJson(g.reward);
			if (!reward || !isGiftAvailable(g.kind, reward))
				throw new Rejected(409, 'not_available', 'This gift can\'t be won yet');

			let score = await trx('scores').where({ user_id: userId }).first('level');
			if ((score ? score.level : 0) < (g.min_level || 0))
				throw new Rejected(403, 'level_too_low', `Reach level ${g.min_level} to win this gift`);
			if (g.current_qty !== null && g.current_qty <= 0)
				throw new Rejected(409, 'sold_out', 'This gift is out of stock');

			if (!g.repeatable || g.weekly_cap) {
				let [{ total, week }] = await trx('gift_redemptions').where({ user_id: userId, gift_id: g.id })
					.select(knex.raw('CAST(COUNT(*) AS SIGNED) as total'),
						knex.raw(`CAST(COALESCE(SUM(created_at >= ${WEEK_SQL}), 0) AS SIGNED) as week`));
				if (!g.repeatable && Number(total) > 0)
					throw new Rejected(409, 'already_won', 'You already won this gift');
				if (g.weekly_cap && Number(week) >= g.weekly_cap)
					throw new Rejected(409, 'weekly_limit', 'You\'ve won this gift as often as you can this week');
			}

			let reqs = await trx('gifttaskdetails').where({ gifttask_id: g.id }).select('jeweltype_id', 'count');
			let have = new Map();
			if (reqs.length > 0) {
				let rows = await trx('jewels').where({ user_id: userId })
					.whereIn('jeweltype_id', reqs.map(r => r.jeweltype_id)).forUpdate().select('jeweltype_id', 'count');
				have = new Map(rows.map(r => [r.jeweltype_id, r.count]));
			}
			if (reqs.some(r => (have.get(r.jeweltype_id) || 0) < r.count))
				throw new Rejected(409, 'missing_jewels', 'Collect all the jewels first');

			for (let r of reqs) {
				await trx('jewels').where({ user_id: userId, jeweltype_id: r.jeweltype_id }).decrement('count', r.count);
				if (r.jeweltype_id === 0 || r.jeweltype_id === 1)
					await trx(r.jeweltype_id === 0 ? 'diamondlog' : 'coinlog')
						.insert({ user_id: userId, count: -r.count, logtext: `Gift ${g.id} redeem` });
			}
			if (g.current_qty !== null)
				await trx('gifttasks').where({ id: g.id }).decrement('current_qty', 1);

			await credit(trx, userId, g, reward, requestId);

			await trx('gift_redemptions').insert({
				user_id: userId, gift_id: g.id, kind: g.kind, request_id: requestId,
				spent: JSON.stringify(reqs), reward: JSON.stringify(reward)
			});
			return g;
		});
		return { gift, replay: false };
	} catch (err) {
		// Two taps with the same requestId at once: the second one hits the unique key.
		if (err && err.code === 'ER_DUP_ENTRY') {
			let prior = await replayOf();
			if (prior) return { gift: prior, replay: true };
		}
		throw err;
	}
};

gifts.Rejected = Rejected;

// Body: { giftId, requestId }. requestId is made by the app, once per tap on Win; a retry with
// the same id returns the first result instead of spending again.
gifts.redeem = async function (req, res, next) {
	let userId = req.user.id;
	try {
		let { gift, replay } = await gifts.redeemGift(userId, req.body.giftId, req.body.requestId);
		return await respond(res, userId, gift, replay);
	} catch (err) {
		if (err instanceof Rejected)
			return res.status(err.status).json({ error: true, code: err.code, message: err.message });
		next(err);
	}
};
