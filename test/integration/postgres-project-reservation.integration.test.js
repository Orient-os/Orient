'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgresTestContext } = require('../helpers/postgres-test-context');
const { reservationCases, fixture } = require('../helpers/project-reservation-cases');

async function postgresStore(t, root, key) {
  const context = await createPostgresTestContext({ prefix: 'reservation_read' });
  t.after(() => context.close());
  const { persistence, pool } = context;
  await persistence.initialize();
  return { source: { kind: 'postgres', db: persistence.db }, pool,
    put: row => pool.query(
      'INSERT INTO idempotency(key, tenant_id, payload, status, updated_at) VALUES ($1,$2,$3,$4,now()) ' +
      'ON CONFLICT (tenant_id,key) DO UPDATE SET payload=EXCLUDED.payload,status=EXCLUDED.status',
      [key.operationId, key.tenantId, row, row.status]),
    remove: () => pool.query('DELETE FROM idempotency WHERE tenant_id=$1 AND key=$2', [key.tenantId, key.operationId]) };
}

reservationCases('PostgreSQL', postgresStore);

test('PostgreSQL always uses a fresh principal transaction, checks status and preserves numeric precision', async t => {
  const f = await fixture(t, postgresStore);
  const { db } = f.store.source;
  const pool = f.store.pool;
  const tx = t.mock.method(db, 'transactionWithPrincipal');
  const direct = t.mock.method(db, 'query', () => assert.fail('unscoped query'));
  await pool.query("INSERT INTO idempotency SELECT key,'other',payload,'failed',now() FROM idempotency");
  assert.ok(await f.read(f.key));
  assert.ok(await f.read(f.key));
  assert.equal(tx.mock.callCount(), 2);
  for (const call of tx.mock.calls) assert.equal(call.arguments[0], f.options.principal);
  assert.equal(direct.mock.callCount(), 0);
  await pool.query("UPDATE idempotency SET status='failed'");
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
  await pool.query("UPDATE idempotency SET status='running',payload=jsonb_set(payload,'{revision}','1.00000000000000001')");
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
  await f.store.remove();
  assert.equal(await f.read(f.key), null);
  f.store.source.db = { query: () => assert.fail('no fallback') };
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
});

test('PostgreSQL cannot disguise an incomplete transaction as an absent row', async t => {
  const f = await fixture(t, postgresStore);
  f.store.source.db = { transactionWithPrincipal: async () => undefined };
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
});
