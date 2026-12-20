'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ApprovalService = require('../../src/core/agent/approval/approval-service');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');

const tenantId = 'approval-step-start';
const userId = 'owner';
const makeScope = () => ({
  tenantId,
  persistencePrincipal: createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'verify-owner' })
});

async function seed(persistence) {
  const scope = makeScope();
  const execution = { executionId: randomUUID(), tenantId, userId, status: 'running', metadata: { tenantId } };
  const step = { step: 1, planRevision: 1, tool: 'project.execute_change', operationId: randomUUID() };
  const approvals = new ApprovalService({ repository: persistence.approvals, tenantId });
  await persistence.executions.insert(execution, scope);
  const approval = await approvals.issue({ ...scope, ...step, executionId: execution.executionId, capability: 'workspace.write' });
  await persistence.approvals.recordDecision(approval.approvalId, {
    status: 'approved', actorId: userId, decidedAt: new Date().toISOString()
  }, tenantId, () => Date.now(), scope.persistencePrincipal);
  return {
    snapshot: { ...execution, steps: [{ ...step, status: 'running' }] },
    approvalConsumption: { ...step, approvalId: approval.approvalId },
    workflow: { workflowId: randomUUID(), userId, tenantId, state: 'WAITING',
      metadata: { approvalBlocked: true, approvalExecutionId: execution.executionId } }
  };
}

async function commit(persistence, fixture) {
  return persistence.commitApprovalStepStart(fixture.snapshot, {
    ...makeScope(), approvalConsumption: fixture.approvalConsumption, reason: 'step_started'
  });
}

async function checkCommitted(persistence, fixture) {
  const scope = makeScope();
  const { approvalId, operationId } = fixture.approvalConsumption;
  const approval = await persistence.approvals.findById(approvalId, scope);
  const checkpoint = await persistence.checkpoints.findLatest(fixture.snapshot.executionId, scope);
  assert.equal(approval.used, true);
  assert.equal(checkpoint.snapshot.steps[0].operationId, operationId);
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-combined-464-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

module.exports = { tenantId, userId, makeScope, seed, commit, checkCommitted, temporaryRoot };
