'use strict';

// Game tab gifts (CLAUDE.md "Game tab gifts"). The gift catalog reuses gifttasks/gifttaskdetails
// and adds a `kind`:
//   physical   the legacy product/cash gifts. Only /getGiftTasks (old apps) lists them.
//   currency   a pack of diamonds or coins
//   story_card a collectible card
//   ai_credit  answers/images/videos/minutes for one AI model (not winnable until the AI gateway)
// New kinds use a fixed `min_level` instead of the weekly per-user target (plus_level), and
// describe what is won in `reward` (JSON, shape per kind in utils/giftCatalog.js).
// total_qty/current_qty NULL means unlimited stock for the new kinds.
//
// gift_redemptions: one row per win of a new-kind gift. (user_id, request_id) is unique, so a
// retried redeem never spends twice; it also counts wins for weekly_cap.
// user_cards: the story cards a user owns (one row per card won, duplicates allowed).
exports.up = async function (knex) {
	await knex.schema.alterTable('gifttasks', table => {
		table.string('kind', 16).notNull().defaultTo('physical').after('id');
		table.integer('min_level').nullable().after('plus_level');
		table.json('reward').nullable();
		table.string('about', 1500).nullable().collate('utf8mb4_unicode_ci');
		table.boolean('repeatable').notNull().defaultTo(true);
		table.integer('weekly_cap').nullable();
		table.json('more_offer').nullable();
		table.index(['kind', 'enabled']);
	});

	await knex.schema.createTable('gift_redemptions', table => {
		table.increments('id');
		table.integer('user_id').unsigned().notNull();
		table.integer('gift_id').unsigned().notNull();
		table.string('kind', 16).notNull();
		table.string('request_id', 64).notNull();
		table.json('spent').notNull();
		table.json('reward').notNull();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.unique(['user_id', 'request_id']);
		table.index(['user_id', 'gift_id', 'created_at']);
		table.foreign('user_id').references('jcusers.id');
		table.foreign('gift_id').references('gifttasks.id');
	});

	await knex.schema.createTable('user_cards', table => {
		table.increments('id');
		table.integer('user_id').unsigned().notNull();
		table.string('card_id', 64).notNull();
		table.string('set_id', 64).notNull();
		table.integer('gift_id').unsigned().nullable();
		table.timestamp('won_at').defaultTo(knex.fn.now());
		table.index(['user_id', 'set_id']);
		table.index(['user_id', 'card_id']);
		table.foreign('user_id').references('jcusers.id');
	});
};

exports.down = async function (knex) {
	await knex.schema.dropTableIfExists('user_cards');
	await knex.schema.dropTableIfExists('gift_redemptions');
	await knex.schema.alterTable('gifttasks', table => {
		table.dropIndex(['kind', 'enabled']);
		table.dropColumn('kind');
		table.dropColumn('min_level');
		table.dropColumn('reward');
		table.dropColumn('about');
		table.dropColumn('repeatable');
		table.dropColumn('weekly_cap');
		table.dropColumn('more_offer');
	});
};
