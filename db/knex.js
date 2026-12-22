'use strict';

const environment = process.env.NODE_ENV || 'development';

let config;

if (environment === 'production')
	config = require('../knexfile_production.js')[environment];
else if (environment === 'test')
	config = require('../knexfile_test.js')[environment];
else
	config = require('../knexfile_development.js')[environment];

// Never log `config`: it holds the database password.
module.exports = require('knex')(config);