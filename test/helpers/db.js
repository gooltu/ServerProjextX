'use strict';

const knex = require('../../db/knex');

// Mutable, per-user tables touched by the in-scope controllers (registration, game,
// factory, tasksgame, admin, admin gifts). Static lookups seeded once in globalSetup (jeweltype, tasks,
// taskdetails, achievements, factory, factorymaterial) are deliberately left alone.
const MUTABLE_TABLES = [
  'jcusers',
  'invite',
  'scores',
  'jewels',
  'taskusers',
  'achievementusers',
  'factoryuser',
  'factorylogs',
  'diamondlog',
  'coinlog',
  'pointlog',
  'futuretasks',
  'gifttasks',
  'gifttaskdetails',
  'gifttaskusers',
  'admins',
  'adminlogs',
  'deletion_requests',
  'market',
  'wallet',
  'walletlog',
  'allgifts',
  'iap_purchases',
  'gift_redemptions',
  'user_cards',
  'gift_testers',
  'ai_credit_lots',
  'ai_credit_ledger',
  'ai_requests',
  'ai_documents'
];

async function truncateAll() {
  await knex.raw('SET FOREIGN_KEY_CHECKS = 0');
  for (const table of MUTABLE_TABLES) {
    await knex(table).truncate();
  }
  await knex.raw('SET FOREIGN_KEY_CHECKS = 1');
}

module.exports = { knex, truncateAll, MUTABLE_TABLES };
