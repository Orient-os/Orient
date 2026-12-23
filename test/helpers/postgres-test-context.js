'use strict';

const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');

async function withPostgresDeadline(label, operation, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + timeoutMs + 'ms')), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runPostgresCleanup(steps) {
  const failures = [];
  for (const [label, operation, timeoutMs] of steps) {
    try {
      await withPostgresDeadline(label, operation, timeoutMs);
    } catch (error) {
      failures.push(new Error(label + ': ' + error.message, { cause: error }));
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, failures.map(error => error.message).join('; '));
  }
}

function createPostgresTestPool(options) {
  const pool = new Pool({
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    ...options
  });
  const checkedOut = new Set();
  const physicalConnections = new Map();
  // pg-pool.end() can resolve once its client array is empty, before the
  // driver has received the physical connection's end event. A subsequent
  // DROP DATABASE WITH (FORCE) can terminate a still-live backend and emit
  // an otherwise unhandled 57P01 on the pool. Track actual disconnects,
  // not the pool's logical client count.
  pool.on('connect', client => {
    const closed = new Promise(resolve => {
      client.once('end', () => {
        physicalConnections.delete(client);
        resolve();
      });
    });
    physicalConnections.set(client, closed);
  });
  pool.on('acquire', client => checkedOut.add(client));
  pool.on('release', (_error, client) => checkedOut.delete(client));
  pool.on('remove', client => checkedOut.delete(client));
  return {
    pool,
    close: () => runPostgresCleanup([
      ['release checked-out PostgreSQL clients', () => {
        const leaked = [...checkedOut];
        const failures = [];
        for (const client of leaked) {
          try { client.release(true); } catch (error) { failures.push(error); }
        }
        if (leaked.length) throw new AggregateError(failures, leaked.length + ' client(s) still checked out at shutdown');
      }],
      ['end PostgreSQL pool', async () => {
        try {
          await pool.end();
        } finally {
          // Preserve the existing cleanup deadline and any pool.end error;
          // do not swallow an error or proceed on a timed sleep.
          while (physicalConnections.size) {
            await Promise.all([...physicalConnections.values()]);
          }
        }
      }]
    ])
  };
}

async function createPostgresTestContext({
  prefix = 'orient_test',
  connectionString = process.env.DATABASE_URL
} = {}) {
  const normalizedPrefix = String(prefix).toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'orient_test';
  const schema = normalizedPrefix + '_' + randomUUID().replaceAll('-', '');
  const admin = createPostgresTestPool({ connectionString });
  let instance;
  let closePromise;
  function close() {
    closePromise ??= runPostgresCleanup([
      ['close schema pool', () => instance?.close(), 12000],
      ['drop schema ' + schema, () => admin.pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')],
      ['close schema administration pool', () => admin.close(), 12000]
    ]);
    return closePromise;
  }

  try {
    await withPostgresDeadline('create schema ' + schema, () => admin.pool.query('CREATE SCHEMA ' + schema));
    instance = createPostgresTestPool({ connectionString, options: '-c search_path=' + schema });
    return { schema, pool: instance.pool, persistence: new PostgresPersistence({ pool: instance.pool }), close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'PostgreSQL test context setup and cleanup failed');
    }
    throw error;
  }
}

module.exports = { createPostgresTestContext, createPostgresTestPool, runPostgresCleanup, withPostgresDeadline };
