#!/usr/bin/env node
'use strict';

// Jewel AI cost per model and purpose over the last N days, to tune gift and pack sizes
// (docs/jewel-ai-backend-plan.md §4). Reads ai_requests only (metadata, never text).
//   node scripts/ai-cost-report.js [days=7]
// Rupees use AI_INR_PER_USD (default 120: RapidRouter's FX margin, 5% top-up fee and 18% GST).

const knex = require('../db/knex');
const config = require('../utils/config');

function fmt(n, digits = 4) {
	return n === null || n === undefined ? '-' : Number(n).toFixed(digits);
}

async function main() {
	const days = Number(process.argv[2] || 7);
	const rows = await knex('ai_requests')
		.whereRaw('created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)', [days])
		.groupBy('model_key', 'purpose')
		.orderBy(['model_key', 'purpose'])
		.select('model_key', 'purpose',
			knex.raw("SUM(status = 'done') as done"),
			knex.raw("SUM(status = 'failed') as failed"),
			knex.raw("SUM(status IN ('cancelled','expired')) as refunded_cancels"),
			knex.raw("AVG(CASE WHEN status = 'done' THEN prompt_tokens END) as avg_in"),
			knex.raw("AVG(CASE WHEN status = 'done' THEN completion_tokens END) as avg_out"),
			knex.raw("AVG(CASE WHEN status = 'done' THEN cost_usd END) as avg_cost"),
			knex.raw("MAX(CASE WHEN status = 'done' THEN cost_usd END) as max_cost"),
			knex.raw('SUM(cost_usd) as total_cost'),
			knex.raw('SUM(cost_estimated) as estimated'));

	const rate = config.aiInrPerUsd;
	console.log(`Jewel AI, last ${days} days, ₹${rate}/$`);
	console.log(['model', 'purpose', 'done', 'failed', 'cancel/exp', 'avg in', 'avg out', 'avg $/unit', 'avg ₹/unit', 'max ₹/unit', 'total ₹', 'est.'].join('\t'));
	let total = 0;
	for (const r of rows) {
		total += Number(r.total_cost || 0);
		console.log([r.model_key, r.purpose, r.done, r.failed, r.refunded_cancels, fmt(r.avg_in, 0), fmt(r.avg_out, 0),
			fmt(r.avg_cost, 6), fmt(r.avg_cost * rate, 3), fmt(r.max_cost * rate, 3), fmt(r.total_cost * rate, 2), r.estimated].join('\t'));
	}
	console.log(`Total: $${fmt(total, 4)} = ₹${fmt(total * rate, 2)}`);
}

main()
	.catch((err) => { console.error(err.message); process.exitCode = 1; })
	.finally(() => knex.destroy());
