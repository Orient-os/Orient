'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const ToolRegistry = require('../../src/core/tools/tool.registry');

// A successful call is not necessarily a verified project mutation. Use synthetic
// typed tool results to test the audited registry boundary without running commands.
const identity = { tenantId: 'private-tenant', operationId: 'private-operation', step: 1 };
const receiptRef = createHash('sha256')
  .update(identity.tenantId + '\0' + identity.operationId).digest('hex');
const privateText = 'private input and file contents';
const verified = {
  status: 'verified', verification: { status: 'passed', failed: 0 },
  projectOutcome: { kind: 'verified', receiptRef }, privateText
};
const rolledBack = {
  status: 'failed', rollback: { rolledBack: true, restored: [] },
  projectOutcome: { kind: 'rolled_back', receiptRef }, privateText
};

test('project mutation action audit reflects only validated outcome and leaves returned value untouched', async t => {
  for (const [label, result, expected] of [
    ['verified', verified, 'action.succeeded'],
    ['rolled back', rolledBack, 'action.failed'],
    ['unknown', { projectOutcome: { kind: 'unknown' }, privateText }, 'action.failed'],
    ['missing classification', { status: 'verified', privateText }, 'action.failed'],
    ['mismatching receipt identity', {
      ...verified, projectOutcome: { kind: 'verified', receiptRef: 'a'.repeat(64) }
    }, 'action.failed'],
    ['mismatching verification', {
      ...verified, verification: { status: 'failed', failed: 1 }
    }, 'action.failed']
  ]) {
    await t.test(label, async () => {
      const events = [];
      const registry = new ToolRegistry({ actionAudit: { record: async event => events.push(event) } });
      registry.register({
        name: 'project.execute_change', effects: 'local_mutation',
        execute: () => result
      });
      assert.equal(await registry.execute('project.execute_change', { privateText }, identity), result);
      assert.deepEqual(events.map(event => event.type), ['action.started', expected]);
      assert.equal(events[0].actionId, events[1].actionId);
      assert.deepEqual(events.map(event => Object.keys(event).sort()), [
        ['actionId', 'approvalId', 'step', 'tool', 'type'],
        ['actionId', 'approvalId', 'step', 'tool', 'type']
      ]);
      assert.doesNotMatch(JSON.stringify(events), /private|receiptRef|projectOutcome/);
      assert.ok(!JSON.stringify(events).includes(receiptRef));
    });
  }
});

test('non-project tool outcome and thrown error retain existing action audit behavior', async () => {
  const events = [];
  const registry = new ToolRegistry({ actionAudit: { record: async event => events.push(event) } });
  registry.register({ name: 'example.write', effects: 'local_mutation', execute: () => rolledBack });
  registry.register({ name: 'project.execute_change', effects: 'local_mutation', execute() { throw new Error(privateText); } });
  assert.equal(await registry.execute('example.write', {}, identity), rolledBack);
  await assert.rejects(() => registry.execute('project.execute_change', {}, identity), /private input/);
  assert.deepEqual(events.map(event => event.type), [
    'action.started', 'action.succeeded', 'action.started', 'action.failed'
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private|receiptRef|projectOutcome/);
});
