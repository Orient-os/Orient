'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JsonPersistence = require('../../../src/infrastructure/persistence/json-persistence');
const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const ApprovalService = require('../../../src/core/agent/approval/approval-service');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');

for (const adapter of ['JSON', 'SQLite']) {
  test(adapter + ' rolls back approval and step start together if writing the checkpoint fails', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-approval-step-start-'));
    const persistence = adapter === 'JSON'
      ? new JsonPersistence({ rootDir: root })
      : new SqlitePersistence({ filePath: ':memory:' });
    t.after(() => {
      persistence.close?.();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const tenantId = 'tenant-a';
    const userId = 'owner-a';
    const persistencePrincipal = createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'session-a' });
    const options = { tenantId, persistencePrincipal };
    const execution = { executionId: 'exec-a', tenantId, userId, status: 'running', metadata: { tenantId } };
    await persistence.executions.insert(execution, options);
    const approvals = new ApprovalService({ repository: persistence.approvals, tenantId });
    const step = { step: 1, tool: 'danger.write', planRevision: 1, operationId: 'operation-a' };
    const approval = await approvals.issue({
      ...options, ...step, executionId: execution.executionId, capability: 'workspace.write'
    });
    await persistence.approvals.recordDecision(approval.approvalId, {
      status: 'approved', actorId: 'owner-a', decidedAt: new Date().toISOString()
    }, tenantId, () => Date.now(), persistencePrincipal);
    const snapshot = { ...execution, steps: [{ ...step, status: 'running' }] };
    const commitOptions = { ...options, approvalConsumption: { ...step, approvalId: approval.approvalId } };

    const save = persistence.checkpoints.save.bind(persistence.checkpoints);
    persistence.checkpoints.save = (...args) => {
      save(...args);
      throw new Error('failed after checkpoint write');
    };
    await assert.rejects(async () => persistence.commitApprovalStepStart(snapshot, commitOptions), /failed after checkpoint write/);
    assert.equal((await persistence.approvals.findById(approval.approvalId, options)).used, false);
    assert.equal(await persistence.checkpoints.findLatest(execution.executionId, options), null);

    persistence.checkpoints.save = save;
    await persistence.commitApprovalStepStart(snapshot, commitOptions);
    assert.equal((await persistence.approvals.findById(approval.approvalId, options)).used, true);
    const checkpoint = await persistence.checkpoints.findLatest(execution.executionId, options);
    assert.equal(checkpoint.snapshot.steps[0].operationId, step.operationId);
    await assert.rejects(async () => persistence.commitApprovalStepStart(snapshot, commitOptions), { code: 'APPROVAL_CONSUME_FAILED' });
    assert.equal((await persistence.checkpoints.findLatest(execution.executionId, options)).checkpointId, checkpoint.checkpointId);
  });
}
