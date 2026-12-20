'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AgentLoop = require('../../../../src/core/execution/agent-loop');
const ExecutionContext = require('../../../../src/core/execution/execution-context');

function approvalFixture() {
  let consumed = 0;
  let effects = 0;
  const loop = new AgentLoop({
    toolRegistry: {
      requireAuthorization() {},
      has: () => true,
      get: () => ({ name: 'danger.write' }),
      authorizeExecutionContext() {},
      async execute() { effects += 1; return { status: 'ok' }; }
    },
    authorizationService: {
      approvalService: {
        async consume() { consumed += 1; return true; }
      },
      async assertAuthorized() {
        return { requiresApproval: true, approval: { approvalId: 'approval-a' } };
      }
    }
  });
  return {
    get consumed() { return consumed; },
    get effects() { return effects; },
    run(onCheckpoint) {
      const context = new ExecutionContext({
        requestId: 'request-a', executionId: 'execution-a', tenantId: 'tenant-a', input: 'make a change'
      });
      context.start();
      return loop.run({
        plan: { intent: 'test.approval-window', steps: [{ step: 1, tool: 'danger.write', input: 'change' }] },
        context,
        runtimeContext: { tenantId: 'tenant-a', onCheckpoint }
      });
    },
    async atomicCheckpoint({ reason, approvalConsumption }) {
      if (reason === 'step_started' && approvalConsumption) {
        assert.equal(approvalConsumption.approvalId, 'approval-a');
        consumed += 1;
        return { approvalConsumed: true };
      }
    }
  };
}

test('a failed step-start checkpoint leaves approval unused and the tool untouched', async () => {
  const fixture = approvalFixture();
  await assert.rejects(fixture.run(async ({ reason }) => {
    if (reason === 'step_started') throw new Error('checkpoint write failed');
  }), /checkpoint write failed/);
  assert.equal(fixture.effects, 0);
  assert.equal(fixture.consumed, 0);
});

test('resuming a completed operation neither repeats the effect nor consumes approval again', async () => {
  const fixture = approvalFixture();
  const first = await fixture.run(fixture.atomicCheckpoint);
  assert.equal(first.status, 'done');
  const replay = await fixture.run(fixture.atomicCheckpoint);
  assert.equal(replay.status, 'done');
  assert.equal(replay.stepResults[0].idempotencyReused, true);
  assert.equal(fixture.effects, 1);
  assert.equal(fixture.consumed, 1);
});
