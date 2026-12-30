#!/usr/bin/env node
'use strict';

// Jewel AI housekeeping (CLAUDE.md "Jewel AI"). Safe to run any time, e.g. every 10 minutes from cron:
//   1. refunds group-ask holds past their 5-minute expiry, and requests stuck "running" (a crashed process)
//   2. records expiry for credit lots past their date that still had units
// Balances already ignore expired lots and holds; this keeps the history and reports tidy.
//   node scripts/ai-expire.js [staleMinutes=15]

const knex = require('../db/knex');
const { releaseStale, expireLots } = require('../utils/aiCredits');

async function main() {
	const staleMinutes = Number(process.argv[2] || 15);
	console.log(`Refunded stale holds/requests: ${await releaseStale(staleMinutes)}`);
	console.log(`Expired lots: ${await expireLots()}`);
}

main()
	.catch((err) => { console.error(err.message); process.exitCode = 1; })
	.finally(() => knex.destroy());
