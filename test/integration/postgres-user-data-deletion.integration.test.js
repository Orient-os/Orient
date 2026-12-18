'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const { deleteUserData } = require('../../src/infrastructure/data-maintenance/user-data-deletion');
const { fixture, password } = require('../helpers/user-data-deletion-fixture');

test('PostgreSQL tenant deletion verifies its isolated scope and installation deletion clears the remainder', {
  skip: !process.env.DATABASE_URL
}, async t => {
  const name = 'orient_deletion_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  let created = false;
  t.after(async () => {
    try { if (created) await admin.query('DROP DATABASE ' + name); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE DATABASE ' + name);
  created = true;
  const target = new URL(process.env.DATABASE_URL);
  target.pathname = '/' + name;
  const site = fixture(t, 'postgres');
  site.config.databaseUrl = target.toString();
  const pool = new Pool({ connectionString: target.toString() });
  try {
    await new PostgresPersistence({ pool }).initialize();
    for (const [id, tenantId] of [['a', 'tenant-a'], ['b', 'tenant-b']]) {
      await pool.query('INSERT INTO executions(execution_id,tenant_id,payload,updated_at) VALUES ($1,$2,$3,now())',
        [id, tenantId, { executionId: id, metadata: { tenantId } }]);
      await pool.query('INSERT INTO idempotency(key,tenant_id,payload,status,updated_at) VALUES ($1,$2,$3,$4,now())',
        [id, tenantId, { executionId: id }, 'completed']);
    }
    await assert.rejects(deleteUserData({
      ...site, scope: { kind: 'tenant', tenantId: 'tenant-a' }, confirmation: 'DELETE:tenant-a', password
    }), { code: 'DATA_DELETE_DATABASE_BUSY' });
  } finally { await pool.end(); }

  const options = {
    ...site, scope: { kind: 'tenant', tenantId: 'tenant-a' }, confirmation: 'DELETE:tenant-a', password
  };
  await assert.rejects(deleteUserData({
    ...options,
    afterWrite(store) {
      if (store === 'database') {
        throw Object.assign(new Error('interrupted before PostgreSQL commit'), { code: 'TEST_INTERRUPTED' });
      }
    }
  }), { code: 'TEST_INTERRUPTED' });
  const before = new Pool({ connectionString: target.toString() });
  try {
    assert.deepEqual((await before.query('SELECT execution_id FROM executions ORDER BY execution_id')).rows.map(row => row.execution_id), ['a', 'b']);
  } finally { await before.end(); }
  const result = await deleteUserData({ ...options, resume: true });
  assert.equal(result.verified, true);
  assert.deepEqual(result.maintenance, { operation: 'VACUUM ANALYZE', tables: ['idempotency', 'executions'], skipped: [] });
  assert.deepEqual(result.stores.filter(row => row.store === 'executions'), [{ store: 'executions', removed: 1 }]);
  const verify = new Pool({ connectionString: target.toString() });
  try {
    assert.deepEqual((await verify.query('SELECT execution_id FROM executions')).rows.map(row => row.execution_id), ['b']);
    assert.deepEqual((await verify.query('SELECT key FROM idempotency')).rows.map(row => row.key), ['b']);
  } finally { await verify.end(); }
  const query = Client.prototype.query;
  t.mock.method(Client.prototype, 'query', function (statement, ...options) {
    if (statement === 'VACUUM ANALYZE public.executions') {
      return Promise.reject(Object.assign(new Error('private vacuum error fixture'), { code: 'XX000' }));
    }
    return query.call(this, statement, ...options);
  });
  const remaining = await deleteUserData({
    ...site, scope: { kind: 'all' }, confirmation: 'DELETE:ALL', password
  });
  assert.equal(remaining.verified, true);
  assert.deepEqual(remaining.maintenance, {
    operation: 'VACUUM ANALYZE', tables: ['idempotency'],
    skipped: [{ table: 'executions', reason: 'vacuum failed' }]
  });
  assert.doesNotMatch(JSON.stringify(remaining), /private vacuum error fixture/);
  const final = new Pool({ connectionString: target.toString() });
  try { assert.equal((await final.query('SELECT 1 FROM executions')).rowCount, 0); }
  finally { await final.end(); }
});
