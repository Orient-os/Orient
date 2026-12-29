'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SQLite = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');

const id = 'lease-test';
function scope(userId = 'owner', tenantId = 'local') {
  return { tenantId, leaseDurationMs: 100, persistencePrincipal:
    createPersistencePrincipal({ userId, tenantId, role: 'owner', sessionId: 'test' }) };
}
const start = { executionId: id, tenantId: 'local', userId: 'owner', status: 'running' };
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lease-'));
  const filePath = path.join(directory, 'test.db');
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    const store = new SQLite({ filePath });
    stores.push(store);
    return store;
  };
}

test('SQLite resume lease excludes other connections and fences expired tokens', t => {
  const open = fixture(t);
  const a = open().checkpoints;
  const b = open().checkpoints;
  const opts = scope();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  a.save(start, opts);
  const first = a.acquireResumeLease(id, opts);
  assert.throws(() => b.acquireResumeLease(id, opts), { code: 'CHECKPOINT_RESUME_LEASE_HELD' });
  assert.equal(b.renewResumeLease(id, 'invalid', opts), null);
  assert.equal(b.releaseResumeLease(id, 'invalid', opts), false);
  now += 50;
  const renewed = a.renewResumeLease(id, first.leaseId, opts);
  assert.equal(renewed.expiresAtMs, now + 100);
  a.save({ ...start, currentStep: 2 }, opts);
  assert.deepEqual(open().checkpoints.findLatest(id, opts).resumeLease, renewed);
  now = renewed.expiresAtMs;
  assert.equal(a.renewResumeLease(id, first.leaseId, opts), null);
  const next = b.acquireResumeLease(id, opts);
  assert.notEqual(next.leaseId, first.leaseId);
  assert.equal(a.releaseResumeLease(id, first.leaseId, opts), false);
  assert.equal(a.renewResumeLease(id, first.leaseId, opts), null);
  assert.equal(b.releaseResumeLease(id, next.leaseId, opts), true);
  assert.equal(a.findLatest(id, opts).resumeLease, undefined);
  assert.equal(a.findLatest(id, opts).sequence, 2);
});

test('SQLite leases require a scoped intact checkpoint and never expose foreign tokens', t => {
  const store = fixture(t)();
  const repo = store.checkpoints;
  const opts = scope();
  assert.equal(repo.acquireResumeLease(id, opts), null);
  repo.save(start, opts);
  for (const ms of [0, -1, 0.5, Infinity]) {
    assert.throws(() => repo.acquireResumeLease(id, { ...opts, leaseDurationMs: ms }), TypeError);
  }
  assert.throws(() => repo.acquireResumeLease(id));
  assert.equal(repo.acquireResumeLease(id, scope('owner', 'foreign')), null);
  const lease = repo.acquireResumeLease(id, opts);
  assert.equal(repo.findLatest(id, scope('other')), null);
  assert.throws(() => repo.save({ ...start, userId: 'other' }, scope('other')));
  assert.throws(() => repo.save({ ...start, tenantId: 'other' }));
  assert.equal(repo.findLatest(id).resumeLease, undefined);
  for (const method of ['renewResumeLease', 'releaseResumeLease']) {
    assert.throws(() => repo[method](id, lease.leaseId, scope('other')), { code: 'PERSISTENCE_USER_MISMATCH' });
  }
  store.db.run("UPDATE checkpoints SET snapshot_sha256='broken'");
  assert.throws(() => repo.acquireResumeLease(id, opts), { code: 'CHECKPOINT_INTEGRITY_FAILED' });
});

test('SQLite v2 checkpoints migrate intact and start without a lease', t => {
  const open = fixture(t);
  const legacy = open();
  const before = legacy.checkpoints.save(start, scope());
  legacy.db.transaction(() => {
    legacy.db.exec('ALTER TABLE checkpoints DROP COLUMN resume_lease');
    legacy.db.run('DELETE FROM schema_migrations WHERE version = 3');
  });
  const upgraded = open();
  assert.deepEqual(upgraded.checkpoints.findLatest(id, scope()), before);
  assert.ok(upgraded.checkpoints.acquireResumeLease(id, scope()).leaseId);
});
