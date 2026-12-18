'use strict';

const assert = require('node:assert/strict');
const DurableMissionEventSink = require('../../src/core/workflow/durable-mission-event-sink');
const WorkflowDefinition = require('../../src/core/workflow/workflow-definition');
const WorkflowInstance = require('../../src/core/workflow/workflow-instance');

module.exports = async function assertMissionReconciliationPolicy(eventRepository, { tenantId, workflowId }) {
  const sink = new DurableMissionEventSink({ eventRepository, tenantId });
  const mission = new WorkflowInstance({
    tenantId,
    workflowId,
    input: { text: 'fixture input to resume the mission' },
    definition: new WorkflowDefinition({
      id: 'reconciliation-policy', version: 1, name: 'Reconciliation policy',
      steps: [{ id: 'work', tool: 'work' }]
    })
  });
  await sink.recordCreated(mission);
  mission.transition('QUEUED');
  mission.transition('RUNNING');
  mission.markStepRunning('work');
  mission.markStepFailed('work', Object.assign(new Error('private diagnostic fixture'), { code: 'TOOL_TIMEOUT' }));
  await sink.recordSnapshot(mission);

  const [creation, replacement] = await eventRepository.findByAggregateId(workflowId, { tenantId });
  assert.equal(creation.type, 'workflow.created');
  assert.deepEqual(creation.data.input, mission.input);
  assert.equal(replacement.type, 'workflow.snapshot.replaced');
  assert.equal(Object.hasOwn(replacement.data.snapshot, 'input'), false);
  assert.doesNotMatch(JSON.stringify(replacement.data), /private diagnostic fixture/);
  const restored = await sink.reconstruct(workflowId, tenantId);
  assert.deepEqual(restored.input, mission.input);
  assert.equal(restored.tenantId, tenantId);
  assert.deepEqual(restored.steps.work.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
};
