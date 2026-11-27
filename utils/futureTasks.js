'use strict'

let knex = require('../db/knex');

let { DEFAULT_BOMB_MINUTES } = require('./taskConstants');

// Admin-queued tasks (futuretasks, see controllers/admin.js) take priority over the random
// generator. The row lock keeps two concurrent calls from popping the same entry. Resolves
// true if an entry was turned into a taskusers row, false if the queue was empty.
function popFutureTask(user_id) {

  return knex.transaction(trx => {

    return trx('futuretasks').where({ user_id }).forUpdate().first('id', 'tasks')
      .then(row => {

        if (!row || row.tasks.length === 0)
          return false;

        let [entry, ...rest] = row.tasks;
        let taskuser;

        if (entry.is_bomb) {
          let bombtime = new Date();
          bombtime.setTime(bombtime.getTime() + (entry.bomb_minutes || DEFAULT_BOMB_MINUTES) * 60 * 1000);
          taskuser = { user_id, task_id: entry.task_id, is_bomb: 1, bomb_status: 0, completed_at: bombtime };
        } else {
          taskuser = { user_id, task_id: entry.task_id, is_bomb: 0, bomb_status: -1 };
        }

        return trx('futuretasks').where({ id: row.id }).update({ tasks: JSON.stringify(rest) })
          .then(() => trx('taskusers').insert(taskuser))
          .then(() => true);

      });

  });

}

module.exports = { popFutureTask };
