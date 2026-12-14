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
    assert.equal(repository.findByApprovalExecutionId({
      executionId: 'execution-legacy', tenantId: 'tenant-a', userId: 'user-b'
    }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
