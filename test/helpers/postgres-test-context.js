'use strict';

const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');

async function createPostgresTestContext({
  prefix = 'orient_test',
  connectionString = process.env.DATABASE_URL
} = {}) {
  void prefix;
  const pool = new Pool({ connectionString });
  return {
    schema: 'public',
    pool,
    persistence: new PostgresPersistence({ pool }),
    async close() {
      await pool.end();
    }
  };
}

module.exports = { createPostgresTestContext };
