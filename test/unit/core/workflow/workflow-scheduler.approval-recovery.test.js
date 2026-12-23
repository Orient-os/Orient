'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WorkflowDefinition, WorkflowInstance, WorkflowScheduler } = require('../../../../src/core/workflow');

test('synchronous recovery leaves approval-blocked workflows for explicit approval recovery', () => {
  const instance = new WorkflowInstance({ definition: new WorkflowDefinition({ id: 'approval-recovery', version: 1, name: 'Approval recovery', steps: [{ id: 'a', tool: 'noop' }] }), workflowId: 'approval-blocked-recover' });
  instance.transition('QUEUED');
  instance.transition('RUNNING');
  instance.transition('WAITING');
  instance.metadata = { approvalBlocked: true, approvalExecutionId: 'execution-a', approvalId: 'approval-a' };
  const repository = { findAll() { return [instance.toJSON()]; } };
  const scheduler = new WorkflowScheduler({ maxConcurrent: 1, workflowRepository: repository });

  assert.equal(scheduler.recoverPersisted(), 0);
  assert.equal(scheduler.queue.length, 0);
});
