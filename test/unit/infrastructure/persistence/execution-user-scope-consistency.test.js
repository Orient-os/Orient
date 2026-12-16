'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SqlitePersistence = require('../../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const JsonExecutionRepository = require('../../../../src/infrastructure/persistence/json/execution.repository');
const JsonEventRepository = require('../../../../src/infrastructure/persistence/json/event.repository');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

const USER_A = createPersistencePrincipal({
  tenantId: 'tenant-a',
  userId: 'user-a',
  role: 'user',
  sessionId: 'session-a'
});

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedExecution(repository, executionId, {
  tenantId = 'tenant-a',
  userId,
  metadataUserId,
  updatedAt = '2026-01-01T00:00:00.000Z'
} = {}) {
  const metadata = { tenantId };
  if (metadataUserId !== undefined) metadata.userId = metadataUserId;
  const execution = { executionId, status: 'completed', updatedAt, metadata };
  if (userId !== undefined) execution.userId = userId;
  repository.insert(execution, { tenantId });
}

test('SQLite event reads require the execution tenant inside the owner EXISTS predicate', () => {
  const root = tempRoot('orient-sqlite-event-tenant-exists-');
  const persistence = new SqlitePersistence({ filePath: path.join(root, 'orient.db') });
  try {
    seedExecution(persistence.executions, 'shared-execution', {
      tenantId: 'tenant-b',
      userId: 'user-a'
    });
    persistence.events.append({
      id: 'tenant-a-event',
      executionId: 'shared-execution',
      type: 'execution.completed',
      data: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });

    assert.deepEqual(
      persistence.events.findByExecutionId('shared-execution', {
        tenantId: 'tenant-a',
        persistencePrincipal: USER_A
      }),
      [],
      'an event must not become visible through an execution with the same id in another tenant'
    );
  } finally {
    persistence.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite rejects conflicting execution identities in id, list, page, and event reads', () => {
  const root = tempRoot('orient-sqlite-conflicting-identity-');
  const persistence = new SqlitePersistence({ filePath: path.join(root, 'orient.db') });
  try {
    seedExecution(persistence.executions, 'conflicting', {
      tenantId: 'tenant-a',
      userId: 'user-a',
      metadataUserId: 'user-b'
    });
    persistence.events.append({
      id: 'conflicting-event',
      executionId: 'conflicting',
      type: 'execution.completed',
      data: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });

    assert.equal(
      persistence.executions.findById('conflicting', { tenantId: 'tenant-a', userId: 'user-a' }),
      null
    );
    assert.deepEqual(
      persistence.executions.findAll({ tenantId: 'tenant-a', userId: 'user-a' }),
      []
    );
    assert.deepEqual(
      persistence.executions.findPage({ tenantId: 'tenant-a', userId: 'user-a', limit: 10, offset: 0 }),
      { total: 0, limit: 10, offset: 0, executions: [] }
    );
    assert.deepEqual(
      persistence.events.findByExecutionId('conflicting', {
        tenantId: 'tenant-a',
        persistencePrincipal: USER_A
      }),
      []
    );
  } finally {
    persistence.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite user pages count and paginate only that user, including multiple records', () => {
  const root = tempRoot('orient-sqlite-user-pagination-');
  const persistence = new SqlitePersistence({ filePath: path.join(root, 'orient.db') });
  try {
    for (const [executionId, userId, updatedAt] of [
      ['a-1', 'user-a', '2026-01-01T00:01:00.000Z'],
      ['a-2', 'user-a', '2026-01-01T00:02:00.000Z'],
      ['a-3', 'user-a', '2026-01-01T00:03:00.000Z'],
      ['b-1', 'user-b', '2026-01-01T00:04:00.000Z'],
      ['b-2', 'user-b', '2026-01-01T00:05:00.000Z']
    ]) {
      seedExecution(persistence.executions, executionId, { userId, updatedAt });
    }

    const page = persistence.executions.findPage({ tenantId: 'tenant-a', userId: 'user-a', limit: 2, offset: 1 });
    assert.equal(page.total, 3);
    assert.equal(page.limit, 2);
    assert.equal(page.offset, 1);
    assert.deepEqual(page.executions.map(item => item.executionId), ['a-2', 'a-1']);
  } finally {
    persistence.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite user reads reject unowned, foreign-tenant, and orphan-event records', () => {
  const root = tempRoot('orient-sqlite-user-edge-cases-');
  const persistence = new SqlitePersistence({ filePath: path.join(root, 'orient.db') });
  try {
    seedExecution(persistence.executions, 'unowned', { tenantId: 'tenant-a' });
    seedExecution(persistence.executions, 'foreign-tenant', { tenantId: 'tenant-b', userId: 'user-a' });
    persistence.events.append({
      id: 'unowned-event',
      executionId: 'unowned',
      type: 'execution.completed',
      data: { tenantId: 'tenant-a' }
    }, { tenantId: 'tenant-a' });
    persistence.events.append({
      id: 'orphan-event',
      executionId: 'does-not-exist',
      type: 'execution.completed',
      data: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });

    assert.equal(
      persistence.executions.findById('unowned', { tenantId: 'tenant-a', userId: 'user-a' }),
      null
    );
    assert.equal(
      persistence.executions.findById('foreign-tenant', { tenantId: 'tenant-a', userId: 'user-a' }),
      null
    );
    assert.deepEqual(
      persistence.events.findByExecutionId('unowned', {
        tenantId: 'tenant-a',
        persistencePrincipal: USER_A
      }),
      []
    );
    assert.deepEqual(
      persistence.events.findByExecutionId('does-not-exist', {
        tenantId: 'tenant-a',
        persistencePrincipal: USER_A
      }),
      []
    );
  } finally {
    persistence.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('JSON execution reads reject conflicting user identities in every available user-scoped path', () => {
  const root = tempRoot('orient-json-conflicting-identity-');
  const executionsPath = path.join(root, 'executions.json');
  fs.writeFileSync(executionsPath, JSON.stringify([{
    executionId: 'conflicting',
    status: 'completed',
    userId: 'user-a',
    metadata: { tenantId: 'tenant-a', userId: 'user-b' }
  }]));
  const repository = new JsonExecutionRepository(executionsPath);
  try {
    assert.equal(repository.findById('conflicting', { tenantId: 'tenant-a', userId: 'user-a' }), null);
    assert.deepEqual(repository.findAll({ tenantId: 'tenant-a', userId: 'user-a' }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('JSON event reads fail closed for an unowned, conflicting, foreign-tenant, or orphan execution', {
  skip: typeof fs.constants.O_NOFOLLOW !== 'number'
}, () => {
  const root = tempRoot('orient-json-event-user-scope-');
  const executionsPath = path.join(root, 'executions.json');
  const eventsPath = path.join(root, 'events.json');
  fs.writeFileSync(executionsPath, JSON.stringify([
    { executionId: 'unowned', metadata: { tenantId: 'tenant-a' } },
    { executionId: 'conflicting', userId: 'user-a', metadata: { tenantId: 'tenant-a', userId: 'user-b' } },
    { executionId: 'foreign-tenant', userId: 'user-a', metadata: { tenantId: 'tenant-b', userId: 'user-a' } }
  ]));
  const repository = new JsonEventRepository(eventsPath);
  try {
    repository.append({ id: 'unowned-event', executionId: 'unowned', type: 'event', data: { tenantId: 'tenant-a' } }, { tenantId: 'tenant-a' });
    repository.append({ id: 'conflicting-event', executionId: 'conflicting', type: 'event', data: { tenantId: 'tenant-a' } }, { tenantId: 'tenant-a' });
    repository.append({ id: 'foreign-event', executionId: 'foreign-tenant', type: 'event', data: { tenantId: 'tenant-a' } }, { tenantId: 'tenant-a' });
    repository.append({ id: 'orphan-event', executionId: 'orphan', type: 'event', data: { tenantId: 'tenant-a', userId: 'user-a' } }, { tenantId: 'tenant-a' });

    for (const executionId of ['unowned', 'conflicting', 'foreign-tenant', 'orphan']) {
      assert.deepEqual(
        repository.findByExecutionId(executionId, { tenantId: 'tenant-a', persistencePrincipal: USER_A }),
        [],
        executionId
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('JSON event reads fail closed when executions.json is missing or corrupt', {
  skip: typeof fs.constants.O_NOFOLLOW !== 'number'
}, () => {
  const root = tempRoot('orient-json-event-missing-executions-');
  const executionsPath = path.join(root, 'executions.json');
  const eventsPath = path.join(root, 'events.json');
  const repository = new JsonEventRepository(eventsPath);
  try {
    repository.append({ id: 'orphan-event', executionId: 'orphan', type: 'event', data: { tenantId: 'tenant-a', userId: 'user-a' } }, { tenantId: 'tenant-a' });
    assert.deepEqual(
      repository.findByExecutionId('orphan', { tenantId: 'tenant-a', persistencePrincipal: USER_A }),
      []
    );

    fs.writeFileSync(executionsPath, '{not-json');
    assert.deepEqual(
      repository.findByExecutionId('orphan', { tenantId: 'tenant-a', persistencePrincipal: USER_A }),
      []
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
