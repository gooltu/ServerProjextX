'use strict';

let knex = require('../db/knex');

// What a newly verified player starts with. Used by registration (verifyCode, via the default
// export) and by the admin full reset (utils/adminResetUser.js, via seedInitialGame).

const STARTING_JEWELS = { 0: 1, 1: 500, 3: 5, 6: 4, 9: 3 }; // jeweltype_id -> count; 0..17 all get a row
const JEWEL_TYPE_COUNT = 18;
const FACTORY_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
// Achievements 1, 3, 6, 9, 12 and 15 are deliberately not handed out at the start.
const ACHIEVEMENT_IDS = [2, 4, 5, 7, 8, 10, 11, 13, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];
const TASK_IDS = [1, 2, 3, 4, 5];

/**
 * Inserts the starting game rows for a user who has none, and marks them initialized.
 * Callers that are resetting a user must clear the old rows first.
 */
async function seedInitialGame(trx, userId) {
  await trx('factoryuser').insert(FACTORY_IDS.map(factory_id => ({ factory_id, user_id: userId })));
  await trx('scores').insert({ user_id: userId });
  await trx('wallet').insert({ user_id: userId });

  let jewels = [];
  for (let id = 0; id < JEWEL_TYPE_COUNT; id++) {
    let count = STARTING_JEWELS[id] || 0;
    jewels.push({ user_id: userId, jeweltype_id: id, count, total_count: count });
  }
  await trx('jewels').insert(jewels);

  await trx('achievementusers').insert(ACHIEVEMENT_IDS.map(achievement_id => ({ user_id: userId, achievement_id })));
  await trx('taskusers').insert(TASK_IDS.map(task_id => ({ user_id: userId, task_id })));
  await trx('jcusers').where({ id: userId }).update({ initialized: true });
}

// Fire-and-forget, as registration has always called it.
module.exports = function (userid) {

  console.log('GAME INITIALIZATION');
  knex.transaction(trx => seedInitialGame(trx, userid))
    .then(() => {
      console.log('GAME INITIALIZATION SUCCESSFUL')
    })
    .catch(err => {
      console.log(err);
    });

};

module.exports.seedInitialGame = seedInitialGame;
module.exports.STARTING_JEWELS = STARTING_JEWELS;
