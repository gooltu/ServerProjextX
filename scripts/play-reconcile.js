#!/usr/bin/env node
'use strict';

// Backstop for Google Play Billing (CLAUDE.md "Google Play Billing"). Safe to run any time,
// e.g. hourly from cron:
//   1. retries Play consume for credited purchases Play hasn't confirmed (an unconsumed,
//      unacknowledged purchase is auto-refunded by Play after 3 days)
//   2. revokes purchases Google reports as voided (refunds, chargebacks) in the last N days
//   node scripts/play-reconcile.js [days=30]
// Uses the same env/.env as the app (PLAY_* and the database).

const knex = require('../db/knex');
const { retryPendingConsumes, reconcileVoided } = require('../utils/playPurchases');

async function main() {
	const days = Number(process.argv[2] || 30);
	const consumes = await retryPendingConsumes();
	console.log(`Consume retries: ${consumes.consumed}/${consumes.attempted} succeeded`);
	const voided = await reconcileVoided(days);
	console.log(`Voided purchases: ${voided.seen} reported, ${voided.revoked} newly revoked`);
}

main()
	.catch((err) => { console.error(err.message); process.exitCode = 1; })
	.finally(() => knex.destroy());
