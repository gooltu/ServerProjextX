'use strict';

// Account deletion (Google Play User Data policy):
// - deletion_requests: requests submitted from the public web form (GET/POST /account/delete),
//   processed by an admin (routes/admin.js) or scripts/process-deletion.js.
// - adminlogs.target_user_id: ON DELETE SET NULL, so deleting a jcusers row keeps the audit
//   trail (with the user reference cleared) instead of being blocked by the foreign key.
exports.up = function (knex) {
	return knex.schema.createTable('deletion_requests', function (table) {
		table.increments('id');
		table.bigInteger('phone').unsigned().notNull();
		table.string('reason', 1000).nullable().collate('utf8mb4_unicode_ci');
		table.string('status', 16).notNull().defaultTo('pending'); // pending | done | rejected
		table.integer('user_id').unsigned().nullable(); // resolved at processing time, no FK (row is deleted)
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.timestamp('processed_at').nullable();
		table.index(['status']);
		table.index(['phone']);
	})
	.then(() => knex.schema.alterTable('adminlogs', function (table) {
		table.dropForeign('target_user_id');
	}))
	.then(() => knex.schema.alterTable('adminlogs', function (table) {
		table.foreign('target_user_id').references('jcusers.id').onDelete('SET NULL');
	}));
};

exports.down = function (knex) {
	return knex.schema.alterTable('adminlogs', function (table) {
		table.dropForeign('target_user_id');
	})
	.then(() => knex.schema.alterTable('adminlogs', function (table) {
		table.foreign('target_user_id').references('jcusers.id');
	}))
	.then(() => knex.schema.dropTableIfExists('deletion_requests'));
};
