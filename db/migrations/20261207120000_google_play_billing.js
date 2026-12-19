'use strict';

// Google Play Billing (CLAUDE.md "Google Play Billing"):
// - iap_purchases: one row per Play purchase token we've credited. token_hash (SHA-256 of the
//   token) is the unique key, since tokens are too long to index directly.
// - scores.bombs: bombs bought from Play, spent by POST /sendBomb.
// - taskusers.sent_by: the sender of a gifted bomb (no FK, nulled by utils/deleteUser.js).
exports.up = function (knex) {
	return knex.schema.createTable('iap_purchases', function (table) {
		table.increments('id');
		table.integer('user_id').unsigned().notNull();
		table.string('product_id', 128).notNull();
		table.text('purchase_token').notNull();
		table.specificType('token_hash', 'char(64)').notNull();
		table.string('order_id', 128).nullable();
		table.integer('quantity').notNull().defaultTo(1);
		table.json('grant').notNull();
		table.boolean('is_test').notNull().defaultTo(false);
		table.string('status', 16).notNull().defaultTo('credited'); // credited | revoked
		table.timestamp('purchase_time').nullable();
		table.timestamp('consumed_at').nullable();
		table.timestamp('revoked_at').nullable();
		table.json('revoke_shortfall').nullable();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.unique(['token_hash']);
		table.index(['user_id']);
		table.index(['order_id']);
		table.index(['status', 'consumed_at']);
		table.foreign('user_id').references('jcusers.id');
	})
	.then(() => knex.schema.alterTable('scores', function (table) {
		table.integer('bombs').notNull().defaultTo(0);
	}))
	.then(() => knex.schema.alterTable('taskusers', function (table) {
		table.integer('sent_by').unsigned().nullable();
		table.index(['sent_by']);
	}));
};

exports.down = function (knex) {
	return knex.schema.alterTable('taskusers', function (table) {
		table.dropIndex(['sent_by']);
		table.dropColumn('sent_by');
	})
	.then(() => knex.schema.alterTable('scores', function (table) {
		table.dropColumn('bombs');
	}))
	.then(() => knex.schema.dropTableIfExists('iap_purchases'));
};
