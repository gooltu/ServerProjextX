'use strict';

// Picks which credit lot (and so which model) pays for a request (docs/jewel-ai-backend-plan.md §5).
// - 'auto': Fast chat models only, never Smart. The lot that expires soonest goes first; ties go
//   to the cheaper model, then the older lot.
// - a model key: only that model's lots, soonest expiry first.
// The choice is made once per request, when the unit is taken, and never changes mid-answer.

let { getModel, isAvailable } = require('./aiCatalog');

function expectedCost(model) {
	return model.expectedUsd.in * 4 + model.expectedUsd.out; // ~4:1 input:output, for tie-breaks only
}


/**
 * @param {Array<{ id, model_key, units_left, expires_ts }>} lots usable lots (units_left > 0, not
 *   expired); expires_ts is epoch seconds (UNIX_TIMESTAMP in SQL, so no time-zone guessing here)
 * @param {string} choice 'auto' or a catalog key
 * @param {{ kind?: string, units?: number }} [opts]
 * @returns the chosen lot, or null
 */
function pickLot(lots, choice, opts = {}) {
	let kind = opts.kind || 'chat';
	let units = opts.units || 1;

	let candidates = lots.filter(l => {
		let m = getModel(l.model_key);
		if (!m || !isAvailable(m.key) || m.kind !== kind || l.units_left < units) return false;
		return choice === 'auto' ? m.tier === 'fast' : m.key === choice;
	});

	candidates.sort((a, b) =>
		(Number(a.expires_ts) - Number(b.expires_ts)) ||
		(expectedCost(getModel(a.model_key)) - expectedCost(getModel(b.model_key))) ||
		(Number(a.id) - Number(b.id)));

	return candidates[0] || null;
}

module.exports = { pickLot };
