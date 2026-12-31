'use strict';

module.exports = {
  production: {
    client: 'mysql2',
    connection: {
      host: process.env.durl,
      user: process.env.dusername,
      password: process.env.dpassword,
      database: 'gameserver',
      charset: 'utf8',
      dateStrings: true,
      // TLS to RDS, verified against the AWS RDS root CAs that mysql2 bundles (aws-ssl-profiles).
      // The RDS instance uses rds-ca-rsa2048-g1, and durl is its endpoint, which its cert names.
      // Without TLS, a caching_sha2_password full login needs the server's RSA key, which mysql2
      // won't fetch over plaintext: every reconnect then fails, and enough failures get the app
      // host blocked (ER_HOST_IS_BLOCKED, 28-29 Dec 2026). Over TLS the password goes in the
      // encrypted channel and no key is needed.
      ssl: 'Amazon RDS'
    },
    migrations: {
      directory: './db/migrations'
    }
  }
};
