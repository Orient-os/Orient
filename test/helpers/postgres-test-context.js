'use strict';

const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');

async function createPostgresTestContext({
  prefix = 'orient_test',
  connectionString = process.env.DATABASE_URL
} = {}) {
  const normalizedPrefix = String(prefix).toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'orient_test';
  const schema = normalizedPrefix + '_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  let pool = null;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    pool = new Pool({
      connectionString,
      options: '-c search_path=' + schema
    });
    const persistence = new PostgresPersistence({ pool });
    let closed = false;
    return {
      schema,
      pool,
      persistence,
      async close() {
        if (closed) return;
        closed = true;
        try {
          await pool.end();
        } finally {
          try {
            await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
          } finally {
            await admin.end();
          }
        }
      }
    };
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE').catch(() => {});
    await admin.end().catch(() => {});
    throw error;
  }
}

module.exports = { createPostgresTestContext };
