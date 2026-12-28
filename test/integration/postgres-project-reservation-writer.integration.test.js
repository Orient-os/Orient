'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresTestContext } = require('../helpers/postgres-test-context');
const { cases, permit, setup } = require('../helpers/reservation-writer-cases');

async function open(t, generation) {
  const ctx = await createPostgresTestContext({ prefix: 'writer' });
  t.after(() => ctx.close());
  const { pool, persistence } = ctx;
  await persistence.initialize();
  // A test-only authority row. No schema change to the application.
  await pool.query('CREATE TABLE authority (id int PRIMARY KEY, version int NOT NULL)');
  await pool.query('INSERT INTO authority VALUES (1,1)');
  const source = { ...generation, kind: 'postgres', db: persistence.db };
  async function authorize(request, client) {
    const { rows } = await client.query('SELECT version FROM authority WHERE id=1 FOR UPDATE');
    if (rows.length !== 1) return null;
    const version = rows[0].version;
    return { ...permit(generation, request), leaseId: 'lease-' + version, version, fencingToken: version };
  }
  return { source, pool, schema: ctx.schema, authorize, repo: persistence.idempotency };
}
cases('PostgreSQL', open);

test('PostgreSQL / replaced lease cannot complete a stale claim', async t => {
  const f = await setup(t, open);
  const w = f.writer();
  const { claim } = await w.begin();
  await f.pool.query('UPDATE authority SET version=2');
  assert.equal((await w.dispatch(claim)).kind, 'denied');
  assert.equal((await f.row()).revision, 1);
});

test('PostgreSQL / a null result or lost acknowledgement never issues a claim', async t => {
  const f = await setup(t, open);
  const { db } = f.source;
  const tx = db.transactionWithPrincipal.bind(db);
  t.mock.method(db, 'transactionWithPrincipal', async () => null);
  assert.deepEqual(await f.writer().begin(), { kind: 'unconfirmed', retryable: false });
  t.mock.restoreAll();
  t.mock.method(db, 'transactionWithPrincipal', async (...args) => { await tx(...args); throw Error('lost'); });
  assert.deepEqual(await f.writer().begin(), { kind: 'unconfirmed', retryable: false });
  t.mock.restoreAll();
  assert.deepEqual(await f.writer().begin(), { kind: 'exists' });
});

test('PostgreSQL / independent processes contend on the same permanent key', async t => {
  const f = await setup(t, open);
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  const worker = require.resolve('../helpers/reservation-writer-process');
  const start = async () => (await execFile(process.execPath,
    [worker, 'postgres', f.schema, f.generation.epoch, 'create'], { timeout: 15000 })).stdout;
  assert.deepEqual((await Promise.all([start(), start()])).sort(), ['created', 'exists']);
  assert.equal((await f.row()).revision, 1);
});

test('PostgreSQL / confirmed terminal after lost commit reply is read back without a second write', async t => {
  const f = await setup(t, open);
  const w = f.writer();
  const sent = await w.dispatch((await w.begin()).claim);
  const { db } = f.source;
  const tx = db.transactionWithPrincipal.bind(db);
  let calls = 0;
  t.mock.method(db, 'transactionWithPrincipal', async (...args) => {
    const outcome = await tx(...args);
    if (++calls === 1) throw Error('ack lost');
    return outcome;
  });
  assert.deepEqual(await w.fail(sent.claim, 'TOOL_FAILED'), { kind: 'already_committed' });
  assert.equal(calls, 2);
  assert.equal((await f.row()).revision, 3);
});

test('PostgreSQL / an empty RETURNING set cannot confirm a write', async t => {
  const f = await setup(t, open);
  const tx = f.source.db.transactionWithPrincipal.bind(f.source.db);
  t.mock.method(f.source.db, 'transactionWithPrincipal', (principal, work) => tx(principal, client =>
    work({ query: async (sql, args) => {
      const result = await client.query(sql, args);
      return sql.includes('RETURNING') ? { rowCount: 1, rows: [] } : result;
    } })));
  assert.deepEqual(await f.writer().begin(), { kind: 'unconfirmed', retryable: false });
  assert.equal(await f.row(), null);
});

test('PostgreSQL / authority row excludes competing lease changes through commit', async t => {
  const f = await setup(t, open);
  let checked = false;
  const w = f.writer({ authorize: async (request, client) => {
    const grant = await f.authorize(request, client);
    const competitor = await f.pool.connect();
    try {
      await competitor.query('BEGIN');
      await assert.rejects(competitor.query('SELECT * FROM authority FOR UPDATE NOWAIT'), { code: '55P03' });
      checked = true;
    } finally {
      await competitor.query('ROLLBACK');
      competitor.release();
    }
    return grant;
  } });
  assert.equal((await w.begin()).kind, 'created');
  assert.equal(checked, true);
  assert.equal((await f.pool.query('UPDATE authority SET version=2')).rowCount, 1);
});
