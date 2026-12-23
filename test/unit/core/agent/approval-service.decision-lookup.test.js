'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ApprovalService = require('../../../../src/core/agent/approval/approval-service');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

test('durable decision lookup scopes the exact approval and execution, including consumed decisions', async () => {
  const persistencePrincipal = createPersistencePrincipal({
    tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'test'
  });
  const row = {
    approvalId: 'approval', executionId: 'execution', tenantId: 'local', userId: 'owner',
    decision: { status: 'approved', actorId: 'owner-session' }, used: true, expiresAt: 1,
    scope: { private: 'not returned' }
  };
  const service = new ApprovalService({ repository: { findById(id, options) {
    assert.equal(options.persistencePrincipal, persistencePrincipal);
    return id === row.approvalId ? row : null;
  } } });
  const scope = { approvalId: 'approval', executionId: 'execution', persistencePrincipal };
  const decision = await service.getDecisionForExecution(scope);
  assert.deepEqual(decision, {
    approvalId: 'approval', executionId: 'execution', tenantId: 'local',
    decision: { status: 'approved', actorId: 'owner-session' }, used: true, expiresAt: 1
  });
  decision.decision.status = 'rejected';
  assert.equal(row.decision.status, 'approved');
  assert.equal(await service.getDecisionForExecution({ ...scope, executionId: 'other' }), null);
  row.userId = 'another-user';
  assert.equal(await service.getDecisionForExecution(scope), null);
  await assert.rejects(service.getDecisionForExecution({ ...scope, persistencePrincipal: null }),
    { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' });
});
