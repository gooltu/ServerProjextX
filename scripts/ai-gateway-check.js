#!/usr/bin/env node
'use strict';

// Jewel AI gateway check (CLAUDE.md "Jewel AI"):
//   node scripts/ai-gateway-check.js            balance check; exits 2 below AI_LOW_BALANCE_INR (for cron alerts)
//   node scripts/ai-gateway-check.js --smoke    also sends one tiny answer per enabled catalog model
// Needs the AI_* env vars. Never prints keys or prompts.

const config = require('../utils/config');
const aiCatalog = require('../utils/aiCatalog');
const aiGateway = require('../utils/aiGateway');

async function main() {
	const balance = await aiGateway.getBalanceInr();
	console.log(`Gateway balance: ₹${balance.toFixed(2)}`);
	if (config.aiLowBalanceInr !== null && balance < config.aiLowBalanceInr) {
		console.error(`LOW BALANCE: below ₹${config.aiLowBalanceInr}`);
		process.exitCode = 2;
	}

	if (!process.argv.includes('--smoke')) return;
	for (const model of Object.values(aiCatalog.MODELS)) {
		if (!aiCatalog.isAvailable(model.key)) continue;
		const started = Date.now();
		try {
			const out = await aiGateway.streamChat(model, [{ role: 'user', content: 'Reply with the single word: ok' }], {
				userId: 0, onDelta: () => {}
			});
			const u = out.usage || {};
			console.log(`${model.key} (${out.gatewayModel}) OK in ${Date.now() - started} ms via ${out.provider || '?'}: ` +
				`${u.promptTokens} in / ${u.completionTokens} out, $${u.costUsd}`);
		} catch (err) {
			console.error(`${model.key} FAILED: ${err.status || ''} ${err.code || ''} ${err.message}`);
			process.exitCode = 1;
		}
	}
}

main().catch((err) => { console.error(`${err.status || ''} ${err.code || ''} ${err.message}`); process.exitCode = 1; });
