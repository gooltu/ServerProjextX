'use strict';

// Test a gift before it goes live (CLAUDE.md "Game tab gifts").
// gifttasks.status: draft (nobody sees it) | testing (only its gift_testers see and can win it) |
// live | disabled. `enabled` stays, kept true only while status is live, so the legacy
// /getGiftTasks and anything else reading `enabled` behave as before. Existing gifts become
// live or disabled from their `enabled`.
//
// gift_testers: the test accounts (ADMIN_GAME_CONTROL_PHONES, utils/testAccounts.js) that can
// see and win a gift while it is testing.
exports.up = async function (knex) {
	await knex.schema.alterTable('gifttasks', table => {
		table.string('status', 16).notNull().defaultTo('live').after('enabled');
	});
	await knex('gifttasks').where({ enabled: false }).update({ status: 'disabled' });

	await knex.schema.createTable('gift_testers', table => {
		table.increments('id');
		table.integer('gift_id').unsigned().notNull();
		table.integer('user_id').unsigned().notNull();
		table.integer('added_by').unsigned().nullable();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.unique(['gift_id', 'user_id']);
		table.index(['user_id']);
		table.foreign('gift_id').references('gifttasks.id');
		table.foreign('user_id').references('jcusers.id');
	});
};

exports.down = async function (knex) {
	await knex.schema.dropTableIfExists('gift_testers');
	await knex.schema.alterTable('gifttasks', table => {
		table.dropColumn('status');
	});
};
