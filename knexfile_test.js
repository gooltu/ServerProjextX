'use strict';

module.exports = {
  test: {
    client: 'mysql2',
    connection: {
      host: process.env.TEST_DB_HOST || '127.0.0.1',
      port: Number(process.env.TEST_DB_PORT) || 13307,
      user: process.env.TEST_DB_USER || 'root',
      password: process.env.TEST_DB_PASSWORD || 'test',
      database: process.env.TEST_DB_NAME || 'gameserver_test',
      charset: 'utf8',
      dateStrings: true,
      // TLS, as in production: without it a fresh MySQL 8's first caching_sha2_password login
      // fails (mysql2 won't fetch the RSA key over plaintext). The local server's cert is the
      // self-signed one MySQL generates at startup, so it isn't verified here.
      ssl: { rejectUnauthorized: false }
    },
    migrations: {
      directory: './db/migrations'
    },
    pool: { min: 1, max: 5 }
  }
};
