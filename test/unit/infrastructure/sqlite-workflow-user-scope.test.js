'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');


test('SQLite workflow save rejects a userId-scoped update to a foreign workflow', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-workflow-user-scope-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.workflows.save({
      workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-b',
      state: 'WAITING', metadata: { userId: 'user-b', approvalBlocked: true }
    }, 'tenant-a');
    assert.throws(
      () => persistence.workflows.save({
        workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-a',
        state: 'COMPLETED', metadata: { userId: 'user-a', approvalBlocked: false }
      }, 'tenant-a', { userId: 'user-a' }),
      error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
    );
    assert.equal(persistence.workflows.findById('workflow-user-b', 'tenant-a').state, 'WAITING');
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('SQLite workflow finders consistently include legacy metadata.userId records', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-workflow-legacy-user-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.workflows.save({
      workflowId: 'workflow-legacy-user', tenantId: 'tenant-a', state: 'WAITING',
      metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-legacy' }
    }, 'tenant-a');
    assert.equal(persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-a' }).length, 1);
    assert.equal(persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-b' }).length, 0);
    assert.equal(persistence.workflows.findByApprovalExecutionId({
      executionId: 'execution-legacy', tenantId: 'tenant-a', userId: 'user-a'
    })?.workflowId, 'workflow-legacy-user');
    assert.deepEqual(persistence.workflows.findByApprovalExecutionId({
      executionId: 'execution-legacy', tenantId: 'tenant-a', userId: 'user-b'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISMATCH' });
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('SQLite workflow enumeration includes unowned rows for fail-closed recovery without exposing foreign rows', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-workflow-unowned-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    for (const item of [
      { workflowId: 'owned', userId: 'user-a', metadata: { userId: 'user-a' } },
      { workflowId: 'foreign', userId: 'user-b', metadata: { userId: 'user-b' } },
      { workflowId: 'legacy-metadata-owner', metadata: { userId: 'user-a' } },
      { workflowId: 'conflicting-identity', userId: 'user-b', metadata: { userId: 'user-a' } },
      { workflowId: 'unowned', metadata: {} }
    ]) persistence.workflows.save({ ...item, tenantId: 'tenant-a', state: 'WAITING' }, 'tenant-a');
    const rows = persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true });
    assert.deepEqual(rows.map(item => item.workflowId).sort(), ['legacy-metadata-owner', 'owned', 'unowned']);
    assert.deepEqual(
      persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-b' }).map(item => item.workflowId).sort(),
      ['conflicting-identity', 'foreign']
    );
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});



test('SQLite workflow identity treats an empty top-level userId as missing and falls back to metadata', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-workflow-empty-user-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    for (const item of [
      { workflowId: 'empty-top-level', userId: '', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-empty' } },
      { workflowId: 'null-top-level', userId: null, metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-null' } },
      { workflowId: 'missing-top-level', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-missing' } },
      { workflowId: 'conflicting', userId: 'user-b', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-conflict' } },
      { workflowId: 'both-empty', userId: '', metadata: { userId: '', approvalBlocked: true, approvalExecutionId: 'execution-unowned' } },
      { workflowId: 'both-missing', metadata: { approvalBlocked: true, approvalExecutionId: 'execution-unowned-missing' } }
    ]) persistence.workflows.save({ ...item, tenantId: 'tenant-a', state: 'WAITING' }, 'tenant-a');

    assert.deepEqual(
      persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-a' }).map(item => item.workflowId).sort(),
      ['empty-top-level', 'missing-top-level', 'null-top-level']
    );
    assert.deepEqual(
      persistence.workflows.findAll({ tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true }).map(item => item.workflowId).sort(),
      ['both-empty', 'both-missing', 'empty-top-level', 'missing-top-level', 'null-top-level']
    );
    assert.equal(persistence.workflows.findByApprovalExecutionId({
      executionId: 'execution-empty', tenantId: 'tenant-a', userId: 'user-a'
    })?.workflowId, 'empty-top-level');
    assert.deepEqual(persistence.workflows.findByApprovalExecutionId({
      executionId: 'execution-empty', tenantId: 'tenant-a', userId: 'user-b'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISMATCH' });
    assert.deepEqual(persistence.workflows.findByApprovalExecutionId({
      executionId: 'execution-unowned', tenantId: 'tenant-a', userId: 'user-a'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISSING' });

    const updated = persistence.workflows.save({
      workflowId: 'empty-top-level', userId: '', tenantId: 'tenant-a', state: 'COMPLETED',
      metadata: { userId: 'user-a', approvalBlocked: false, approvalExecutionId: 'execution-empty' },
      checkpoint: { revision: 1 }
    }, 'tenant-a', { userId: 'user-a' });
    assert.equal(updated.state, 'COMPLETED');
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('SQLite execution userId-scoped update refuses an unowned execution', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-execution-user-scope-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.executions.insert({ executionId: 'unowned', status: 'running', metadata: { tenantId: 'tenant-a' } }, { tenantId: 'tenant-a' });
    assert.equal(persistence.executions.update('unowned', {
      metadata: { tenantId: 'tenant-a', recovery: { status: 'recovery_blocked' } }
    }, { tenantId: 'tenant-a', userId: 'user-a' }), null);
    assert.equal(persistence.executions.findById('unowned', { tenantId: 'tenant-a' }).metadata.recovery, undefined);
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('SQLite execution cancellation is user-scoped and preserves secondary recovery write failure', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-execution-cancel-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.executions.insert({
      executionId: 'execution-owned', userId: 'user-a', status: 'running',
      metadata: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });
    persistence.executions.insert({
      executionId: 'execution-foreign', userId: 'user-b', status: 'running',
      metadata: { tenantId: 'tenant-a', userId: 'user-b' }
    }, { tenantId: 'tenant-a' });
    assert.equal(persistence.executions.requestCancellation(
      'execution-foreign', 'approval_expired', { tenantId: 'tenant-a', userId: 'user-a' }
    ), null);
    assert.equal(persistence.executions.findById('execution-foreign', { tenantId: 'tenant-a' }).cancellationRequested, undefined);
    const updated = persistence.executions.requestCancellation(
      'execution-owned',
      'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED',
      { tenantId: 'tenant-a', userId: 'user-a', recoveryWriteFailureCode: 'EXECUTION_WRITE_FAILED' }
    );
    assert.equal(updated.cancellationRequested, true);
    assert.equal(updated.cancellationReason, 'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED');
    assert.equal(updated.metadata.approvalRecoveryWriteFailureCode, 'EXECUTION_WRITE_FAILED');
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('SQLite execution enumeration uses top-level userId before legacy metadata userId', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-execution-identity-precedence-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.executions.insert({
      executionId: 'conflicting', userId: 'user-b', status: 'running',
      metadata: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });
    assert.deepEqual(
      persistence.executions.findAll({ tenantId: 'tenant-a', userId: 'user-a' }).map(item => item.executionId),
      []
    );
    assert.deepEqual(
      persistence.executions.findAll({ tenantId: 'tenant-a', userId: 'user-b' }).map(item => item.executionId),
      ['conflicting']
    );
    assert.equal(persistence.executions.findById('conflicting', {
      tenantId: 'tenant-a', userId: 'user-a'
    }), null);
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
