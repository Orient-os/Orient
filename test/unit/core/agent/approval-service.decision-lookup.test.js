'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ApprovalService = require('../../../../src/core/agent/approval/approval-service');

test('decision lookup returns only the matching execution decision and consumption state', async () => {
  const record = {
    approvalId: 'approval-a',
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    expiresAt: '2026-12-09T23:00:00.000Z',
    used: true,
    decision: { status: 'approved', actorId: 'owner-a', decidedAt: '2026-12-09T20:00:00.000Z' },
    scope: { private: 'must-not-escape' }
  };
  const service = new ApprovalService({
    tenantId: 'tenant-a',
    repository: {
      async findById(approvalId, { tenantId }) {
        return approvalId === record.approvalId && tenantId === record.tenantId ? record : null;
      }
    }
  });

  assert.deepEqual(await service.getDecisionForExecution({
    approvalId: 'approval-a', executionId: 'execution-a', tenantId: 'tenant-a'
  }), {
    approvalId: 'approval-a',
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    decision: record.decision,
    used: true,
    expiresAt: record.expiresAt
  });
  assert.equal(await service.getDecisionForExecution({
    approvalId: 'approval-a', executionId: 'execution-b', tenantId: 'tenant-a'
  }), null);
  assert.equal(await service.getDecisionForExecution({
    approvalId: 'approval-a', executionId: 'execution-a', tenantId: 'tenant-b'
  }), null);
});
