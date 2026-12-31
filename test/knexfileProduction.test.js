'use strict';

// The production DB connection must use verified TLS to RDS (see knexfile_production.js).
// No database is needed: these check the config mysql2 builds from it.

const path = require('path');
const { X509Certificate } = require('crypto');
// Not in mysql2's package exports, so load it by path: it's what turns `ssl: '<profile>'` into
// the options passed to tls.connect.
const ConnectionConfig = require(path.join(path.dirname(require.resolve('mysql2')), 'lib/connection_config.js'));

const knexfile = require('../knexfile_production');

function sslOf() {
  return new ConnectionConfig({ ...knexfile.production.connection, host: 'db.example' }).ssl;
}

describe('knexfile_production TLS', () => {

  test('uses the Amazon RDS profile with certificate verification on', () => {
    expect(knexfile.production.connection.ssl).toBe('Amazon RDS');
    let ssl = sslOf();
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(Array.isArray(ssl.ca)).toBe(true);
  });

  test("bundles the CA the prod instance uses (rds-ca-rsa2048-g1, ap-south-2)", () => {
    let subjects = sslOf().ca.map(pem => new X509Certificate(pem).subject);
    expect(subjects.some(s => s.includes('CN=Amazon RDS ap-south-2 Root CA RSA2048 G1'))).toBe(true);
  });

});
