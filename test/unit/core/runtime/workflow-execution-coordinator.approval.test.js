'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WorkflowDefinition = require('../../../../src/core/workflow/workflow-definition');
const WorkflowInstance = require('../../../../src/core/workflow/workflow-instance');
const WorkflowRepository = require('../../../../src/infrastructure/persistence/json/workflow.repository');
const EventRepository = require('../../../../src/infrastructure/persistence/json/event.repository');
const MissionEventRecovery = require('../../../../src/core/workflow/mission-event-recovery');
const WorkflowExecutionCoordinator = require('../../../../src/core/runtime/workflow-execution-coordinator');
const WorkflowScheduler = require('../../../../src/core/workflow/workflow-scheduler');

function createCoordinator(root) {
  const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
  const coordinator = new WorkflowExecutionCoordinator({
    scheduler: {},
    workflowRepository: repository,
    tenantId: 'tenant-a',
    executeRequest: async () => ({ ok: true })
  });
  return { repository, coordinator };
}

async function saveApprovalBlockedWorkflow(repository, { workflowId, executionId, approvalId }) {
  const definition = new WorkflowDefinition({
    id: 'orient.request.execution',
    version: 1,
    name: 'ORIENT Request Execution',
    steps: [{ id: 'agent-runtime', agent: 'ORIENT_RUNTIME' }]
  });
  const instance = new WorkflowInstance({
    definition,
    workflowId,
    tenantId: 'tenant-a',
    input: { text: 'perform a guarded operation' }
  });
  instance.transition('QUEUED');
  instance.transition('RUNNING');
  instance.transition('WAITING');
  instance.metadata = {
    taskId: workflowId,
    executionId,
    approvalBlocked: true,
    approvalExecutionId: executionId,
    approvalId,
    approvalRequiredAt: new Date().toISOString()
  };
  await repository.save(instance, 'tenant-a');
  return instance;
}

test('new durable workflows persist a stable taskId alias before any worker starts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-workflow-task-identity-'));
  try {
    const { repository, coordinator } = createCoordinator(root);
    const created = coordinator.createInstance('persist task identity', {
      workflowId: 'task-identity-1'
    });
    assert.equal(created.instance.metadata.taskId, 'task-identity-1');
    assert.equal(created.instance.workflowId, 'task-identity-1');
    await repository.save(created.instance, 'tenant-a');
    const persisted = await repository.findById('task-identity-1', 'tenant-a');
    assert.equal(persisted.metadata.taskId, persisted.workflowId);
    assert.equal(persisted.metadata.executionId, undefined);
    assert.equal(persisted.metadata.approvalId, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approved execution reconciles its blocked workflow to a durable completed state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-workflow-approval-resume-'));
  try {
    const { repository, coordinator } = createCoordinator(root);
    await saveApprovalBlockedWorkflow(repository, {
      workflowId: 'workflow-approval-complete',
      executionId: 'execution-approval-complete',
      approvalId: 'approval-complete'
    });

    const reconciled = await coordinator.reconcileApprovalResume('execution-approval-complete', {
      resumed: true,
      result: { status: 'verified' },
      execution: { executionId: 'execution-approval-complete', status: 'completed' }
    });

    assert.equal(reconciled.workflowId, 'workflow-approval-complete');
    assert.equal(reconciled.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(reconciled.steps['agent-runtime'].state, WorkflowDefinition.STEP_STATES.COMPLETED);
    assert.equal(reconciled.steps['agent-runtime'].result.executionId, 'execution-approval-complete');
    assert.equal(reconciled.metadata.taskId, 'workflow-approval-complete');
    assert.equal(reconciled.metadata.executionId, 'execution-approval-complete');
    assert.equal(reconciled.metadata.approvalBlocked, false);
    assert.equal(reconciled.metadata.approvalDecisionStatus, 'approved');

    const persisted = await repository.findById('workflow-approval-complete', 'tenant-a');
    assert.equal(persisted.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(persisted.metadata.approvalBlocked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('expired approval terminalizes only the workflow carrying that exact challenge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-workflow-approval-expire-'));
  try {
    const { repository, coordinator } = createCoordinator(root);
    await saveApprovalBlockedWorkflow(repository, {
      workflowId: 'workflow-approval-expire',
      executionId: 'execution-approval-expire',
      approvalId: 'approval-expired'
    });

    assert.equal(await coordinator.expireApprovalWorkflow('execution-approval-expire', 'wrong-approval'), false);
    assert.equal((await repository.findById('workflow-approval-expire', 'tenant-a')).metadata.approvalBlocked, true);

    const expired = await coordinator.expireApprovalWorkflow('execution-approval-expire', 'approval-expired');
    assert.equal(expired.state, WorkflowInstance.STATES.CANCELLED);
    assert.equal(expired.metadata.approvalBlocked, false);
    assert.equal(expired.metadata.approvalDecisionStatus, 'expired');
    assert.equal(expired.metadata.cancellationReason, 'approval_expired');

    const persisted = await repository.findById('workflow-approval-expire', 'tenant-a');
    assert.equal(persisted.state, WorkflowInstance.STATES.CANCELLED);
    assert.equal(persisted.metadata.approvalDecisionStatus, 'expired');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approval challenge refresh and rejection update the same tenant-scoped workflow', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-workflow-approval-reject-'));
  try {
    const { repository, coordinator } = createCoordinator(root);
    await saveApprovalBlockedWorkflow(repository, {
      workflowId: 'workflow-approval-reject',
      executionId: 'execution-approval-reject',
      approvalId: 'approval-old'
    });

    assert.equal(await coordinator.updateApprovalChallenge('execution-approval-reject', 'approval-new'), true);
    const refreshed = await repository.findById('workflow-approval-reject', 'tenant-a');
    assert.equal(refreshed.metadata.taskId, 'workflow-approval-reject');
    assert.equal(refreshed.metadata.executionId, 'execution-approval-reject');
    assert.equal(refreshed.metadata.approvalId, 'approval-new');
    assert.equal(refreshed.metadata.approvalBlocked, true);

    const cancelled = await coordinator.cancelApprovalWorkflow('execution-approval-reject', 'owner_rejected');
    assert.equal(cancelled.state, WorkflowInstance.STATES.CANCELLED);
    assert.equal(cancelled.metadata.approvalBlocked, false);
    assert.equal(cancelled.metadata.approvalDecisionStatus, 'rejected');
    assert.equal(cancelled.metadata.cancellationReason, 'owner_rejected');

    assert.equal(await coordinator.updateApprovalChallenge('execution-approval-reject', 'approval-late'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('synchronous workflow coordinator durably pauses and indexes an approval challenge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sync-workflow-approval-e2e-'));
  try {
    const repository = new WorkflowRepository(path.join(root, 'workflows.json'));
    const events = new EventRepository(path.join(root, 'events.json'));
    const scheduler = new WorkflowScheduler({
      workflowRepository: repository,
      tenantId: 'tenant-a',
      maxRetries: 3
    });
    const coordinator = new WorkflowExecutionCoordinator({
      scheduler,
      workflowRepository: repository,
      persistence: { workflows: repository, events },
      tenantId: 'tenant-a',
      executeRequest: async () => {
        throw Object.assign(new Error('Human approval is required'), {
          code: 'APPROVAL_REQUIRED',
          executionContext: {
            executionId: 'execution-sync-coordinator',
            approvalId: 'approval-sync-coordinator'
          }
        });
      }
    });

    const result = await coordinator.execute('perform guarded work');

    assert.equal(result.type, 'workflow_waiting');
    assert.equal(result.state, 'WAITING');
    assert.equal(result.execution.metadata.approvalBlocked, true);
    assert.equal(result.execution.metadata.taskId, result.workflowId);
    assert.equal(result.execution.metadata.approvalExecutionId, 'execution-sync-coordinator');
    assert.equal(result.execution.metadata.approvalId, 'approval-sync-coordinator');
    assert.equal(result.execution.steps['agent-runtime'].state, WorkflowDefinition.STEP_STATES.PENDING);
    assert.equal(result.execution.retry.attempt, 0);

    const persisted = await repository.findByApprovalExecutionId({
      executionId: 'execution-sync-coordinator',
      tenantId: 'tenant-a'
    });
    assert.equal(persisted.workflowId, result.workflowId);
    assert.equal(persisted.state, 'WAITING');
    assert.equal(persisted.metadata.approvalBlocked, true);
    assert.equal(persisted.metadata.approvalId, 'approval-sync-coordinator');

    const missionEvents = events.findByAggregateId(result.workflowId, { tenantId: 'tenant-a' });
    assert.ok(missionEvents.some(event => event.type === 'workflow.step.running'));
    assert.ok(missionEvents.some(event => event.type === 'workflow.approval.required'));
    const recovery = new MissionEventRecovery({ eventRepository: events, workflowRepository: repository });
    const recovered = await recovery.reconcile(result.workflowId, 'tenant-a');
    assert.equal(recovered.workflow.state, 'WAITING');
    assert.equal(recovered.workflow.metadata.approvalBlocked, true);
    assert.equal(recovered.workflow.steps['agent-runtime'].state, WorkflowDefinition.STEP_STATES.PENDING);

    const createdEvent = missionEvents.find(event => event.type === 'workflow.created');
    assert.ok(createdEvent);
    assert.equal(createdEvent.data.workflowId, result.workflowId);
    assert.equal(createdEvent.data.tenantId, 'tenant-a');
    assert.deepEqual(createdEvent.data.input, { text: 'perform guarded work' });
    assert.ok(createdEvent.data.definition);
    assert.ok(createdEvent.data.metadata);

    const resumed = await coordinator.reconcileApprovalResume('execution-sync-coordinator', {
      result: { approved: true },
      execution: { executionId: 'execution-sync-coordinator', status: 'completed' }
    });
    assert.equal(resumed.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(resumed.metadata.approvalBlocked, false);

    const recoveredAfterApproval = await recovery.reconcile(result.workflowId, 'tenant-a');
    assert.equal(recoveredAfterApproval.status, 'HEALTHY');
    assert.equal(recoveredAfterApproval.workflow.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(recoveredAfterApproval.workflow.metadata.approvalBlocked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workflow cancellation distinguishes owner rejection from general cancellation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-approval-cancel-reason-'));
  try {
    const { repository, coordinator } = createCoordinator(root);
    await saveApprovalBlockedWorkflow(repository, {
      workflowId: 'workflow-user-cancelled',
      executionId: 'execution-user-cancelled',
      approvalId: 'approval-user-cancelled'
    });
    await coordinator.cancelApprovalWorkflow('execution-user-cancelled', 'user_cancelled');
    const userCancelled = (await repository.findAll({ tenantId: 'tenant-a' }))
      .find(record => record.workflowId === 'workflow-user-cancelled');
    assert.equal(userCancelled.metadata.approvalDecisionStatus, 'cancelled');

    await saveApprovalBlockedWorkflow(repository, {
      workflowId: 'workflow-owner-rejected',
      executionId: 'execution-owner-rejected',
      approvalId: 'approval-owner-rejected'
    });
    await coordinator.cancelApprovalWorkflow('execution-owner-rejected', 'owner_rejected');
    const ownerRejected = (await repository.findAll({ tenantId: 'tenant-a' }))
      .find(record => record.workflowId === 'workflow-owner-rejected');
    assert.equal(ownerRejected.metadata.approvalDecisionStatus, 'rejected');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('reloaded mission retains approval identity and completes the resumed approval after event policy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-approval-event-policy-reload-'));
  try {
    const workflows = new WorkflowRepository(path.join(root, 'workflows.json'));
    const events = new EventRepository(path.join(root, 'events.json'));
    const workflowId = 'workflow-policy-reload';
    const executionId = 'execution-policy-reload';
    const approvalId = 'approval-policy-reload';
    const definition = new WorkflowDefinition({
      id: 'orient.request.execution',
      version: 1,
      name: 'ORIENT Request Execution',
      steps: [{ id: 'agent-runtime', agent: 'ORIENT_RUNTIME' }]
    });
    const instance = new WorkflowInstance({
      definition,
      workflowId,
      tenantId: 'tenant-a',
      input: { text: 'resume a guarded operation' }
    });
    const coordinator = new WorkflowExecutionCoordinator({
      scheduler: {},
      workflowRepository: workflows,
      persistence: { workflows, events },
      tenantId: 'tenant-a',
      executeRequest: async () => ({ ok: true })
    });

    await coordinator.missionEventSink.recordCreated(instance);
    await coordinator.missionEventSink.append(instance, 'workflow.state.changed', {
      workflowId,
      leaseId: 'lease-policy-reload',
      from: 'CREATED',
      to: 'QUEUED',
      metadata: {}
    }, { persist: false });
    await coordinator.missionEventSink.append(instance, 'workflow.state.changed', {
      workflowId,
      leaseId: 'lease-policy-reload',
      from: 'QUEUED',
      to: 'RUNNING',
      metadata: {}
    }, { persist: false });
    await coordinator.missionEventSink.append(instance, 'workflow.approval.required', {
      workflowId,
      leaseId: 'lease-policy-reload',
      stepId: 'agent-runtime',
      executionId,
      approvalId,
      approvalRequiredAt: '2026-11-30T12:00:00.000Z'
    }, { persist: false });

    const recovery = new MissionEventRecovery({ eventRepository: events, workflowRepository: workflows });
    const reloaded = await recovery.reconcile(workflowId, 'tenant-a');
    assert.equal(reloaded.workflow.state, WorkflowInstance.STATES.WAITING);
    assert.equal(reloaded.workflow.metadata.approvalBlocked, true);
    assert.equal(reloaded.workflow.metadata.approvalExecutionId, executionId);
    assert.equal(reloaded.workflow.metadata.approvalId, approvalId);
    assert.equal(reloaded.workflow.input.text, 'resume a guarded operation');

    const resumed = await coordinator.reconcileApprovalResume(executionId, {
      result: { approved: true },
      execution: { executionId, status: 'completed' }
    });
    assert.equal(resumed.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(resumed.metadata.approvalBlocked, false);
    assert.equal(resumed.metadata.approvalDecisionStatus, 'approved');

    const replayed = await recovery.reconcile(workflowId, 'tenant-a');
    assert.equal(replayed.workflow.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(replayed.workflow.metadata.approvalBlocked, false);
    assert.equal(replayed.workflow.metadata.approvalDecisionStatus, 'approved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('approval resume appends a replayable snapshot event before durable state replacement', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-approval-event-recovery-'));
  try {
    const workflows = new WorkflowRepository(path.join(root, 'workflows.json'));
    const events = new EventRepository(path.join(root, 'events.json'));
    const coordinator = new WorkflowExecutionCoordinator({
      scheduler: {},
      workflowRepository: workflows,
      persistence: { workflows, events },
      tenantId: 'tenant-a',
      executeRequest: async () => ({ ok: true })
    });
    const instance = await saveApprovalBlockedWorkflow(workflows, {
      workflowId: 'workflow-approval-event',
      executionId: 'execution-approval-event',
      approvalId: 'approval-event'
    });
    await coordinator.missionEventSink.recordCreated(instance);
    const result = await coordinator.reconcileApprovalResume('execution-approval-event', {
      result: { approved: true },
      execution: { executionId: 'execution-approval-event', status: 'completed' }
    });
    assert.equal(result.state, WorkflowInstance.STATES.COMPLETED);
    const eventTypes = events.findByAggregateId(instance.workflowId, { tenantId: 'tenant-a' }).map(event => event.type);
    assert.deepEqual(eventTypes, ['workflow.created', 'workflow.snapshot.replaced']);
    const recovery = new MissionEventRecovery({ eventRepository: events, workflowRepository: workflows });
    const recovered = await recovery.reconcile(instance.workflowId, 'tenant-a');
    assert.equal(recovered.status, 'HEALTHY');
    assert.equal(recovered.workflow.state, WorkflowInstance.STATES.COMPLETED);
    assert.equal(recovered.workflow.metadata.approvalBlocked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('approval workflow reconcile, expiry and cancellation reject a foreign workflow owner', async () => {
  const foreign = new WorkflowInstance({
    definition: new WorkflowDefinition({
      id: 'orient.request.execution', version: 1, name: 'ORIENT Request Execution',
      steps: [{ id: 'agent-runtime', agent: 'ORIENT_RUNTIME' }]
    }),
    workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-b',
    input: { text: 'foreign approval' }
  });
  foreign.transition('QUEUED');
  foreign.transition('RUNNING');
  foreign.transition('WAITING');
  foreign.metadata = {
    userId: 'user-b', approvalBlocked: true,
    approvalExecutionId: 'execution-user-b', approvalId: 'approval-user-b'
  };
  const calls = [];
  const repository = {
    async findByApprovalExecutionId(options) {
      calls.push({ kind: 'lookup', options });
      return foreign.toJSON();
    },
    async findAll(options) {
      calls.push({ kind: 'enumerate', options });
      return [foreign.toJSON()];
    },
    async save(value, tenantId, options) {
      calls.push({ kind: 'save', value, tenantId, options });
      return value;
    }
  };
  const coordinator = new WorkflowExecutionCoordinator({
    scheduler: {}, workflowRepository: repository, tenantId: 'tenant-a', userId: 'user-a',
    executeRequest: async () => ({ ok: true })
  });
  await assert.rejects(
    coordinator.reconcileApprovalResume('execution-user-b', {
      execution: { executionId: 'execution-user-b', status: 'completed' }
    }),
    error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
  );
  await assert.rejects(
    coordinator.expireApprovalWorkflow('execution-user-b', 'approval-user-b'),
    error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
  );
  await assert.rejects(
    coordinator.cancelApprovalWorkflow('execution-user-b', 'owner_rejected'),
    error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
  );
  assert.equal(calls.filter(call => call.kind === 'save').length, 0);
  assert.ok(calls.filter(call => call.kind === 'lookup').every(call => call.options.userId === 'user-a'));
});
