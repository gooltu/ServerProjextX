'use strict';

// Jewel AI (CLAUDE.md "Jewel AI", docs/jewel-ai-backend-plan.md):
// - ai_credit_lots: units a user holds for one model, from one grant, with its own expiry.
// - ai_credit_ledger: append-only history of every change to those units.
// - ai_requests: one row per answer/image/video/audio job. Metadata only, never prompt or answer text.
// No foreign keys between the three, so utils/deleteUser.js can clear them in any order.
exports.up = async function (knex) {
	await knex.schema.createTable('ai_credit_lots', function (table) {
		table.bigIncrements('id');
		table.integer('user_id').unsigned().notNull();
		table.string('model_key', 32).notNull();
		table.string('unit', 8).notNull(); // answer | image | video | second
		table.integer('units_granted').notNull();
		table.integer('units_left').notNull();
		table.datetime('expires_at').notNull();
		table.string('source', 16).notNull(); // gift | purchase | admin | promo
		table.string('source_ref', 128).notNull();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.unique(['source', 'source_ref', 'model_key']);
		table.index(['user_id', 'model_key', 'expires_at']);
		table.index(['expires_at', 'units_left']);
		table.foreign('user_id').references('jcusers.id');
	});

	await knex.schema.createTable('ai_credit_ledger', function (table) {
		table.bigIncrements('id');
		table.integer('user_id').unsigned().notNull();
		table.bigInteger('lot_id').unsigned().nullable();
		table.string('model_key', 32).notNull();
		table.integer('delta').notNull();
		table.string('reason', 12).notNull(); // grant | spend | refund | expire | revoke | admin
		table.specificType('request_id', 'char(36)').nullable();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.index(['user_id', 'id']);
		table.foreign('user_id').references('jcusers.id');
	});

	await knex.schema.createTable('ai_requests', function (table) {
		table.specificType('id', 'char(36)').primary();
		table.integer('user_id').unsigned().notNull();
		table.string('client_request_id', 64).notNull();
		table.string('purpose', 12).notNull(); // thread | private_ask | catch_up | group_ask
		table.string('model_key', 32).notNull();
		table.string('gateway', 12).nullable();
		table.string('gateway_model', 128).nullable();
		table.bigInteger('lot_id').unsigned().notNull();
		table.integer('units').notNull();
		table.string('status', 10).notNull(); // held | running | done | failed | cancelled | expired
		table.datetime('hold_expires_at').nullable();
		table.integer('prompt_tokens').nullable();
		table.integer('completion_tokens').nullable();
		table.decimal('cost_usd', 12, 8).nullable();
		table.boolean('cost_estimated').notNull().defaultTo(false);
		table.string('provider', 32).nullable();
		table.string('gateway_request_id', 64).nullable();
		table.string('error_code', 48).nullable();
		table.integer('latency_ms').nullable();
		table.integer('first_token_ms').nullable();
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.timestamp('finished_at').nullable();
		table.unique(['user_id', 'client_request_id']);
		table.index(['user_id', 'status']);
		table.index(['status', 'hold_expires_at']);
		table.index(['model_key', 'created_at']);
		table.foreign('user_id').references('jcusers.id');
	});
};

exports.down = async function (knex) {
	await knex.schema.dropTableIfExists('ai_requests');
	await knex.schema.dropTableIfExists('ai_credit_ledger');
	await knex.schema.dropTableIfExists('ai_credit_lots');
};
