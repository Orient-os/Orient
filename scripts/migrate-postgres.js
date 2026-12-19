'use strict';

const { Pool } = require('pg');
const { PostgresDatabase } = require('../src/infrastructure/persistence/postgres/postgres-database');

async function migratePostgres({ env = process.env, createPool = options => new Pool(options) } = {}) {
  const connectionString = env.ORIENT_MIGRATION_DATABASE_URL?.trim();
  if (!connectionString) {
    throw Object.assign(new Error('ORIENT_MIGRATION_DATABASE_URL is required.'), {
      code: 'PERSISTENCE_MIGRATION_DATABASE_URL_REQUIRED'
    });
  }
  const pool = createPool({ connectionString, max: 1, connectionTimeoutMillis: 5000, application_name: 'orient-schema-migration' });
  try {
    await new PostgresDatabase({ pool }).migrateWithProvisionedRole();
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  migratePostgres().then(() => {
    process.stdout.write('ORIENT PostgreSQL schema migrations completed.\n');
  }).catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{2,80}$/.test(error.code)
      ? error.code
      : 'PERSISTENCE_MIGRATION_FAILED';
    process.stderr.write('ORIENT PostgreSQL schema migration failed (' + code + '). Check ORIENT_MIGRATION_DATABASE_URL and the provisioned migrator role.\n');
    process.exitCode = 1;
  });
}

module.exports = { migratePostgres };
