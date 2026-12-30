'use strict';

// Test accounts: phones matching ADMIN_GAME_CONTROL_PHONES (default: the 90000000NN E2E pool,
// stored with country code 91). Only these can have their jewels set by an admin, start a
// queued task on demand, or test a gift before it goes live.
const TEST_PHONES = new RegExp(process.env.ADMIN_GAME_CONTROL_PHONES || '^9190000000\\d\\d$');

function isTestPhone(phone) {
	return TEST_PHONES.test(String(phone));
}

module.exports = { TEST_PHONES, isTestPhone };
