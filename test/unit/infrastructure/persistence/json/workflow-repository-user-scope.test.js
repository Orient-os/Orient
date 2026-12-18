'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkflowRepository = require('../../../../../src/infrastructure/persistence/json/workflow.repository');

test('JSON workflow save rejects a userId-scoped update to a foreign workflow', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-workflow-user-scope-'));
  try {
    const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
    repository.save({
      workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-b',
      state: 'WAITING', metadata: { userId: 'user-b' }
    }, 'tenant-a');
    assert.throws(
      () => repository.save({
        workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-a',
        state: 'COMPLETED', metadata: { userId: 'user-a' }
      }, 'tenant-a', { userId: 'user-a' }),
      error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
    );
    assert.equal(repository.findById('workflow-user-b', 'tenant-a').state, 'WAITING');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('JSON workflow finders consistently include legacy metadata.userId records', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-workflow-legacy-user-'));
  try {
    const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
    repository.save({
      workflowId: 'workflow-legacy-user', tenantId: 'tenant-a', state: 'WAITING',
      metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-legacy' }
    }, 'tenant-a');
    assert.equal(repository.findAll({ tenantId: 'tenant-a', userId: 'user-a' }).length, 1);
    assert.equal(repository.findAll({ tenantId: 'tenant-a', userId: 'user-b' }).length, 0);
    assert.equal(repository.findByApprovalExecutionId({
      executionId: 'execution-legacy', tenantId: 'tenant-a', userId: 'user-a'
    })?.workflowId, 'workflow-legacy-user');
    assert.deepEqual(repository.findByApprovalExecutionId({
      executionId: 'execution-legacy', tenantId: 'tenant-a', userId: 'user-b'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISMATCH' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('JSON workflow enumeration includes unowned rows for fail-closed recovery without exposing foreign rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-workflow-unowned-'));
  try {
    const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
    for (const item of [
      { workflowId: 'owned', userId: 'user-a', metadata: { userId: 'user-a' } },
      { workflowId: 'foreign', userId: 'user-b', metadata: { userId: 'user-b' } },
      { workflowId: 'legacy-metadata-owner', metadata: { userId: 'user-a' } },
      { workflowId: 'conflicting-identity', userId: 'user-b', metadata: { userId: 'user-a' } },
      { workflowId: 'unowned', metadata: {} }
    ]) repository.save({ ...item, tenantId: 'tenant-a', state: 'WAITING' }, 'tenant-a');
    const rows = repository.findAll({ tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true });
    assert.deepEqual(rows.map(item => item.workflowId).sort(), ['legacy-metadata-owner', 'owned', 'unowned']);
    assert.deepEqual(
      repository.findAll({ tenantId: 'tenant-a', userId: 'user-b' }).map(item => item.workflowId).sort(),
      ['conflicting-identity', 'foreign']
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});



test('JSON workflow identity treats an empty top-level userId as missing and falls back to metadata', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-workflow-empty-user-'));
  try {
    const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
    for (const item of [
      { workflowId: 'empty-top-level', userId: '', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-empty' } },
      { workflowId: 'null-top-level', userId: null, metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-null' } },
      { workflowId: 'missing-top-level', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-missing' } },
      { workflowId: 'conflicting', userId: 'user-b', metadata: { userId: 'user-a', approvalBlocked: true, approvalExecutionId: 'execution-conflict' } },
      { workflowId: 'both-empty', userId: '', metadata: { userId: '', approvalBlocked: true, approvalExecutionId: 'execution-unowned' } },
      { workflowId: 'both-missing', metadata: { approvalBlocked: true, approvalExecutionId: 'execution-unowned-missing' } }
    ]) repository.save({ ...item, tenantId: 'tenant-a', state: 'WAITING' }, 'tenant-a');

    assert.deepEqual(
      repository.findAll({ tenantId: 'tenant-a', userId: 'user-a' }).map(item => item.workflowId).sort(),
      ['empty-top-level', 'missing-top-level', 'null-top-level']
    );
    assert.deepEqual(
      repository.findAll({ tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true }).map(item => item.workflowId).sort(),
      ['both-empty', 'both-missing', 'empty-top-level', 'missing-top-level', 'null-top-level']
    );
    assert.equal(repository.findByApprovalExecutionId({
      executionId: 'execution-empty', tenantId: 'tenant-a', userId: 'user-a'
    })?.workflowId, 'empty-top-level');
    assert.deepEqual(repository.findByApprovalExecutionId({
      executionId: 'execution-empty', tenantId: 'tenant-a', userId: 'user-b'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISMATCH' });
    assert.deepEqual(repository.findByApprovalExecutionId({
      executionId: 'execution-unowned', tenantId: 'tenant-a', userId: 'user-a'
    }), { identityFailureCode: 'WORKFLOW_USER_ID_MISSING' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('JSON execution userId-scoped update refuses an unowned execution', () => {
  const ExecutionRepository = require('../../../../../src/infrastructure/persistence/json/execution.repository');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-execution-user-scope-'));
  try {
    const repository = new ExecutionRepository(path.join(root, 'executions.json'));
    repository.insert({ executionId: 'unowned', status: 'running', metadata: { tenantId: 'tenant-a' } }, { tenantId: 'tenant-a' });
    assert.equal(repository.update('unowned', { metadata: { tenantId: 'tenant-a', recovery: { status: 'recovery_blocked' } } }, {
      tenantId: 'tenant-a', userId: 'user-a'
    }), null);
    assert.equal(repository.findById('unowned', { tenantId: 'tenant-a' }).metadata.recovery, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('JSON cancellation fallback preserves the recovery reason and stores write failure separately', () => {
  const ExecutionRepository = require('../../../../../src/infrastructure/persistence/json/execution.repository');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-recovery-cancel-'));
  try {
    const repository = new ExecutionRepository(path.join(root, 'executions.json'));
    repository.insert({
      executionId: 'execution-a', userId: 'user-a', status: 'running',
      metadata: { tenantId: 'tenant-a', userId: 'user-a' }
    }, { tenantId: 'tenant-a' });
    const updated = repository.requestCancellation(
      'execution-a',
      'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED',
      { tenantId: 'tenant-a', userId: 'user-a', recoveryWriteFailureCode: 'EXECUTION_WRITE_FAILED' }
    );
    assert.equal(updated.cancellationReason, 'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED');
    assert.equal(updated.metadata.approvalRecoveryWriteFailureCode, 'EXECUTION_WRITE_FAILED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
