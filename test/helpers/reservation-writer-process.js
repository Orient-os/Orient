'use strict';

// Invoked as a separate process to exercise real runtime lock recovery.
// This process intentionally dies without running release/close handlers.
const fs = require('node:fs');
const path = require('node:path');
const { setup, permit } = require('./reservation-writer-cases');
const { acquireMaintenanceLock } = require('../../src/infrastructure/backup/maintenance-lock');
const createPersistence = require('../../src/infrastructure/persistence/persistence-factory');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const { Pool } = require('pg');

async function worker(kind, location, epoch, cut) {
  let pool;
  const f = await setup(null, (_, generation) => {
    generation.epoch = epoch;
    if (kind === 'postgres') {
      if (!/^writer_[0-9a-f]{32}$/.test(location)) throw Error('Invalid schema');
      pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + location });
      const persistence = new PostgresPersistence({ pool });
      return { source: { ...generation, kind, db: persistence.db },
        authorize: async (request, client) => {
          const { rows } = await client.query('SELECT version FROM authority WHERE id=1 FOR UPDATE');
          const { version } = rows[0];
          return { ...permit(generation, request), leaseId: 'lease-' + version, version, fencingToken: version };
        } };
    }
    const repoRoot = location;
    const maintenanceLock = acquireMaintenanceLock({ repoRoot });
    const { adapter } = createPersistence({ persistenceMode: kind, agentDataDirectory: path.join(repoRoot, 'data', 'agent') });
    const { idempotency: repo, db } = adapter;
    return { source: { ...generation, kind, repoRoot, maintenanceLock, repo, db,
      filePath: repo.filePath, maxBytes: 1024 * 1024 }, authorize: request => permit(generation, request) };
  });
  const w = f.writer();
  const start = await w.begin();
  if (pool) {
    await pool.end();
    process.stdout.write(start.kind);
    return;
  }
  if (start.kind !== 'created') throw Error('Creation failed');
  const kill = () => process.kill(process.pid, 'SIGKILL');
  if (kind === 'json') {
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      if (cut === 'before') kill();
      rename(...args);
    };
    const sync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      sync(fd);
      if (cut === 'after' && fs.fstatSync(fd).isDirectory()) kill();
    };
  } else {
    const { db } = f.source;
    const tx = db.transaction.bind(db);
    db.transaction = work => {
      tx(() => {
        const result = work();
        if (cut === 'before') kill();
        return result;
      });
      kill();
    };
  }
  await w.dispatch(start.claim);
  throw Error('Crash point not reached');
}

if (require.main === module && process.argv.length === 6) {
  worker(...process.argv.slice(2)).catch(e => { console.error(e); process.exit(1); });
}
