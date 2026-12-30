'use strict';

// Jewel AI documents (utils/aiDocuments.js): long answers written as a page in S3 instead of a
// chat bubble. One row per document. The page itself lives in S3 under s3_prefix and is never
// stored here; the row is how deletion and reset find the S3 files, and how a document's
// answers are settled.
exports.up = async function (knex) {
	await knex.schema.createTable('ai_documents', function (table) {
		table.specificType('id', 'char(36)').primary();
		table.integer('user_id').unsigned().notNull();
		table.specificType('request_id', 'char(36)').notNull();
		table.string('kind', 12).notNull(); // report | study | letter | data | guide
		table.string('size', 8).notNull(); // short | long
		table.string('title', 160).notNull();
		table.string('s3_prefix', 128).notNull();
		table.integer('units').notNull(); // extra answers taken for the document (not the chat reply)
		table.string('status', 10).notNull(); // writing | done | partial | failed
		table.timestamp('created_at').defaultTo(knex.fn.now());
		table.timestamp('finished_at').nullable();
		table.index(['user_id', 'created_at']);
		table.index(['request_id']);
		table.foreign('user_id').references('jcusers.id');
	});
};

exports.down = async function (knex) {
	await knex.schema.dropTableIfExists('ai_documents');
};
