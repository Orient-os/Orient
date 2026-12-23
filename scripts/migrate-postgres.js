'use strict';

const { Pool } = require('pg');
const { PostgresDatabase } = require('../src/infrastructure/persistence/postgres/postgres-database');
const { RUNTIME_READ_TABLES } = require('../src/infrastructure/persistence/postgres/postgres-runtime-read-grants');

async function runPostgresSchemaCommand({ env = process.env, createPool = options => new Pool(options), checkOnly }) {
  const connectionString = env.ORIENT_MIGRATION_DATABASE_URL?.trim();
  if (!connectionString) {
    throw Object.assign(new Error('ORIENT_MIGRATION_DATABASE_URL is required.'), {
      code: 'PERSISTENCE_MIGRATION_DATABASE_URL_REQUIRED'
    });
  }
  const pool = createPool({ connectionString, max: 1, connectionTimeoutMillis: 5000, application_name: 'orient-schema-migration' });
  try {
    const database = new PostgresDatabase({ pool });
    return await (checkOnly ? database.checkSchemaWithProvisionedRole() : database.migrateWithProvisionedRole());
  } finally {
    await pool.end();
  }
}

function migratePostgres(options) {
  return runPostgresSchemaCommand({ ...options, checkOnly: false });
}

function checkPostgresSchema(options) {
  return runPostgresSchemaCommand({ ...options, checkOnly: true });
}

async function runCli(args) {
  if (args.length === 0) {
    await migratePostgres();
    process.stdout.write('ORIENT PostgreSQL schema migrations completed.\n');
  } else if (args.length === 1 && args[0] === '--check') {
    const { currentVersion } = await checkPostgresSchema();
    process.stdout.write('ORIENT PostgreSQL migration ledger is current (version ' + currentVersion + ').\n');
  } else {
    throw Object.assign(new Error('Unsupported schema command arguments.'), { code: 'PERSISTENCE_SCHEMA_COMMAND_INVALID' });
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{2,80}$/.test(error.code)
      ? error.code
      : 'PERSISTENCE_MIGRATION_FAILED';
    const nextStep = {
      PERSISTENCE_SCHEMA_NOT_INITIALIZED: 'Run db:migrate on the intended database first.',
      PERSISTENCE_SCHEMA_BEHIND: 'Run db:migrate on the intended database first.',
      PERSISTENCE_SCHEMA_AHEAD: 'Use the ORIENT version that matches this database; do not use an older binary.',
      PERSISTENCE_SCHEMA_HISTORY_INVALID: 'Have a database operator inspect the migration history before making changes.',
      PERSISTENCE_SCHEMA_COMMAND_INVALID: 'Use npm run db:migrate or npm run db:check.'
    }[code] || 'Check ORIENT_MIGRATION_DATABASE_URL and the provisioned migrator role.';
    const invalidReadTable = ['PERSISTENCE_RUNTIME_READ_TABLE_MISSING', 'PERSISTENCE_RUNTIME_READ_TABLE_INVALID'].includes(code) &&
      RUNTIME_READ_TABLES.includes(error.table);
    const detail = invalidReadTable
      ? 'Required runtime read table: ' + error.table + '. Have a database operator inspect the schema; no grants or migrations committed.'
      : nextStep;
    process.stderr.write('ORIENT PostgreSQL schema command failed (' + code + '). ' + detail + '\n');
    process.exitCode = 1;
  });
}

module.exports = { migratePostgres, checkPostgresSchema };
