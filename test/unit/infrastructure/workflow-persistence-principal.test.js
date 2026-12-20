'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JsonWorkflow = require('../../../src/infrastructure/persistence/json/workflow.repository');
const SqliteDatabase = require('../../../src/infrastructure/persistence/sqlite/sqlite-database');
const { SqliteWorkflowRepository } = require('../../../src/infrastructure/persistence/sqlite/workflow.repository');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');

function principal(userId, tenantId = 'tenant-a') {
  return createPersistencePrincipal({ userId, tenantId, role: 'owner', sessionId: 'test-session' });
}

function repositories(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-workflow-principal-'));
  const database = new SqliteDatabase(':memory:');
  t.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    JSON: new JsonWorkflow(path.join(directory, 'workflows.json')),
    SQLite: new SqliteWorkflowRepository(database)
  };
}

function workflow(workflowId, userId = 'owner-a', tenantId = 'tenant-a') {
  return {
    workflowId, userId, tenantId, state: 'WAITING',
    metadata: { approvalBlocked: true, approvalExecutionId: 'execution-1' }
  };
}

for (const adapter of ['JSON', 'SQLite']) {
  test(adapter + ' scopes approval lookup to a validated principal', t => {
    const repository = repositories(t)[adapter];
    const owned = repository.save(workflow('owned'));
    const sameTenant = repository.save(workflow('foreign', 'owner-b'));
    repository.save(workflow('other-tenant', 'owner-a', 'tenant-b'));

    const find = persistencePrincipal => repository.findByApprovalExecutionId({
      executionId: 'execution-1', tenantId: 'tenant-a', persistencePrincipal
    });
    assert.deepEqual(find(principal('owner-a')), owned);
    assert.deepEqual(find(principal('owner-b')), sameTenant);
    assert.equal(find(principal('unknown')), null);
    assert.throws(() => find(principal('owner-a', 'tenant-b')), { code: 'TENANT_PERSISTENCE_MISMATCH' });
    assert.throws(() => find({ ...principal('owner-a') }), { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' });
  });

  test(adapter + ' save checks both the incoming workflow and its existing owner', t => {
    const repository = repositories(t)[adapter];
    const stored = repository.save(workflow('owned'));
    const foreignWrite = { ...stored, state: 'CANCELLED' };
    assert.throws(() => repository.save(foreignWrite, 'tenant-a', {
      persistencePrincipal: principal('owner-b')
    }), { code: 'PERSISTENCE_USER_MISMATCH' });
    assert.throws(() => repository.save({ ...foreignWrite, userId: 'owner-b' }, 'tenant-a', {
      persistencePrincipal: principal('owner-b')
    }), { code: 'PERSISTENCE_USER_MISMATCH' });
    assert.throws(() => repository.save(foreignWrite, 'tenant-a', {
      persistencePrincipal: { ...principal('owner-a') }
    }), { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' });
    assert.deepEqual(repository.findById('owned'), stored);
    assert.equal(repository.save({ ...stored, state: 'COMPLETED' }, 'tenant-a', {
      persistencePrincipal: principal('owner-a')
    }).state, 'COMPLETED');
  });

  test(adapter + ' repair checks the validated owner before replacing a snapshot', t => {
    const repository = repositories(t)[adapter];
    const stored = repository.save(workflow('owned'));
    const expectedRevision = stored.checkpoint?.revision ?? 0;
    const options = { tenantId: 'tenant-a', expectedRevision, targetRevision: expectedRevision + 1 };
    const replacement = { ...stored, state: 'COMPLETED' };
    assert.throws(() => repository.repair(replacement, {
      ...options, persistencePrincipal: principal('owner-b')
    }), { code: 'PERSISTENCE_USER_MISMATCH' });
    assert.deepEqual(repository.findById('owned'), stored);
    assert.equal(repository.repair(replacement, {
      ...options, persistencePrincipal: principal('owner-a')
    }).state, 'COMPLETED');
  });
}

test('SQLite cancellation matches JSON tenant isolation and state transitions', t => {
  for (const repository of Object.values(repositories(t))) {
    const waiting = repository.save(workflow('waiting'));
    repository.save({ ...workflow('running'), state: 'RUNNING' });
    assert.equal(repository.requestCancellation('missing', 'tenant-a'), false);
    assert.equal(repository.requestCancellation('waiting', 'tenant-b'), false);
    assert.deepEqual(repository.findById('waiting'), waiting);
    const cancelled = repository.requestCancellation('waiting', 'tenant-a');
    assert.equal(cancelled.state, 'CANCELLED');
    assert.equal(cancelled.cancelRequested, true);
    const running = repository.requestCancellation('running', 'tenant-a');
    assert.equal(running.state, 'RUNNING');
    assert.equal(running.cancelRequested, true);
    assert.deepEqual(repository.findById('waiting'), cancelled);
  }
});
