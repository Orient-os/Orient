const test = require('node:test');
const AgentService = require('../../../../src/application/agent/agent.service');
const { testExecutionOptions } = require('../../../helpers/execution-principal');
const assert = require('node:assert/strict');

const RequestExecutionCoordinator = require('../../../../src/core/runtime/request-execution-coordinator');
const AgentState = require('../../../../src/core/agent/state/agent-state');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

test('preserves plan identity validation and response classification', () => {
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {},
    recoveryCoordinator: { fail: async () => {} },
    persistence: null,
    persistenceCoordinator: {},
    quotaService: {},
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'user-a',
    workspaceId: 'workspace-a',
    maxInputChars: 100
  });

  const plan = {
    intent: 'memory.search',
    agentId: 'ORIENT_RUNTIME',
    input: { query: 'test' },
    steps: [{ step: 1, tool: 'memory.search', input: { query: 'test' } }]
  };

  const fingerprint = coordinator.planFingerprint(plan);
  assert.equal(coordinator.validateReplannedPlan(plan, fingerprint).valid, false);
  assert.equal(coordinator.resolveResponseType('memory.search'), 'memory_result');
  assert.equal(coordinator.resolveResponseType('tool.execute'), 'tool_result');
});

test('rejects oversized request before orchestration', async () => {
  let orchestrated = false;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => {
        orchestrated = true;
      }
    },
    agentExecutionCoordinator: {},
    recoveryCoordinator: {},
    persistence: null,
    persistenceCoordinator: {},
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 3
  });

  const result = await coordinator.execute('abcd');
  assert.equal(result.code, 'INPUT_TOO_LARGE');
  assert.equal(orchestrated, false);
});


test('reconciles a terminal durable execution instead of replaying an active checkpoint', async () => {
  let executionAttempts = 0;
  let checkpointSaves = 0;

  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async () => {
        executionAttempts += 1;
        throw new Error('resume must not execute');
      }
    },
    recoveryCoordinator: {},
    persistence: {
      executions: {
        findById: async () => ({
          executionId: 'execution-terminal',
          requestId: 'request-terminal',
          goalId: 'goal-terminal',
          tenantId: 'tenant-a',
          metadata: { tenantId: 'tenant-a' },
          input: 'already completed',
          status: 'completed',
          agentLifecycle: 'completed',
          result: { value: 'durable' }
        })
      },
      checkpoints: {
        findLatest: async () => ({
          checkpointId: 'checkpoint-active',
          sequence: 4,
          snapshot: {
            executionId: 'execution-terminal',
            requestId: 'request-terminal',
            goalId: 'goal-terminal',
            tenantId: 'tenant-a',
            metadata: { tenantId: 'tenant-a' },
            input: 'already completed',
            status: 'running',
            agentLifecycle: 'executing',
            plan: { intent: 'test', steps: [{ step: 1, tool: 'test.tool' }] },
            events: []
          },
          snapshotSha256: null
        }),
        save: async (snapshot, options) => {
          checkpointSaves += 1;
          assert.equal(snapshot.status, 'completed');
          assert.equal(options.reason, 'recovery_reconciled_terminal');
          return snapshot;
        }
      }
    },
    persistenceCoordinator: {},
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'user-a',
    workspaceId: 'workspace-a',
    maxInputChars: 1000
  });

  const result = await coordinator.resume('execution-terminal');

  assert.equal(result.resumed, false);
  assert.equal(result.reason, 'execution_already_terminal');
  assert.equal(result.reconciled, true);
  assert.equal(result.execution.status, 'completed');
  assert.equal(executionAttempts, 0);
  assert.equal(checkpointSaves, 1);
});


test('matching terminal checkpoint retains full snapshot and reports no reconciliation on repeated resume', async () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    const identity = {
      executionId: 'execution-terminal', requestId: 'request-terminal', goalId: 'goal-terminal',
      parentExecutionId: null, tenantId: 'tenant-a', userId: 'user-a',
      workspaceId: 'workspace-a', executionVersion: 1
    };
    const summary = { ...identity, input: 'already settled', status };
    const original = {
      checkpointId: 'checkpoint-terminal', sequence: 7,
      snapshot: { ...summary, goal: { id: identity.goalId, input: summary.input, executionId: identity.executionId, status }, events: [] }
    };
    let checkpoint = structuredClone(original);
    let saves = 0;
    let attempts = 0;
    const coordinator = new RequestExecutionCoordinator({
      agentOrchestrator: {},
      agentExecutionCoordinator: { run: async () => { attempts += 1; throw new Error('must not execute'); } },
      recoveryCoordinator: {},
      persistence: {
        executions: { findById: async () => structuredClone(summary) },
        checkpoints: {
          findLatest: async () => structuredClone(checkpoint),
          save: async (snapshot) => { saves++; checkpoint = { snapshot, sequence: checkpoint.sequence + 1 }; }
        }
      },
      persistenceCoordinator: {},
      quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
      quotaPolicy: { toJSON: () => ({}) },
      tenantId: identity.tenantId, userId: identity.userId, workspaceId: identity.workspaceId,
      maxInputChars: 1000
    });
    for (let i = 0; i < 2; i++) {
      const result = await coordinator.resume(identity.executionId);
      assert.equal(result.resumed, false, status);
      assert.equal(result.reason, 'execution_already_terminal', status);
      assert.equal(result.execution.status, status);
      assert.equal(result.reconciled, false, status);
      assert.equal(saves, 0, status + ' must retain checkpoint');
      assert.equal(attempts, 0, status + ' must not replay');
      assert.deepEqual(checkpoint, original);
      assert.equal(checkpoint.snapshot.goal.status, status);
    }
  }
});

test('terminal checkpoint status or identity mismatch still reconciles the durable record without replay', async () => {
  for (const variant of ['status', 'identity', 'no-save']) {
    const identity = {
      executionId: 'execution-terminal', requestId: 'request-terminal', goalId: 'goal-terminal',
      parentExecutionId: null, tenantId: 'tenant-a', userId: 'user-a',
      workspaceId: 'workspace-a', executionVersion: 1
    };
    const summary = { ...identity, input: 'already settled', status: 'failed' };
    const checkpointStatus = variant === 'status' ? 'completed' : variant === 'no-save' ? 'running' : 'failed';
    const goalId = variant === 'identity' ? 'old-goal' : identity.goalId;
    const snapshot = {
      ...summary, status: checkpointStatus, goalId,
      goal: { id: goalId, input: summary.input, executionId: identity.executionId, status: checkpointStatus }
    };
    let saves = 0;
    let attempts = 0;
    const coordinator = new RequestExecutionCoordinator({
      agentOrchestrator: {},
      agentExecutionCoordinator: { run: async () => { attempts++; throw new Error('must not execute'); } },
      recoveryCoordinator: {},
      persistence: {
        executions: { findById: async () => structuredClone(summary) },
        checkpoints: {
          findLatest: async () => ({ snapshot }),
          ...(variant === 'no-save' ? {} : {
            save: async (stored, options) => {
              saves++;
              assert.deepEqual(stored, summary);
              assert.equal(options.reason, 'recovery_reconciled_terminal');
            }
          })
        }
      },
      persistenceCoordinator: {},
      quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
      quotaPolicy: { toJSON: () => ({}) },
      tenantId: identity.tenantId, userId: identity.userId, workspaceId: identity.workspaceId,
      maxInputChars: 1000
    });
    const result = await coordinator.resume(identity.executionId);
    assert.equal(result.reason, 'execution_already_terminal');
    assert.equal(result.resumed, false);
    assert.equal(result.reconciled, variant !== 'no-save', variant);
    assert.equal(saves, variant === 'no-save' ? 0 : 1, variant);
    assert.equal(attempts, 0, variant);
  }
});

test('forwards request-local approval collection to execution without corrupting it', async () => {
  let received = null;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test', steps: [{ step: 1, tool: 'test.tool' }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool' }] }
      })
    },
    agentExecutionCoordinator: {
      run: async (args) => {
        received = args;
        args.context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
        args.context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);
        args.context.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        args.context.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        return {
          plan: args.plan,
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ replanned: false }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async () => {},
      persistEvents: async () => {}
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'user-a',
    workspaceId: 'workspace-a',
    maxInputChars: 1000
  });

  const approvals = { 1: { approvalId: 'approval-1' } };
  await coordinator.execute('run approved tool', testExecutionOptions(coordinator, { approvals }));

  assert.strictEqual(received.approvals, approvals);
  assert.equal(received.requestId.length > 0, true);
  assert.equal(received.input, 'run approved tool');
  assert.equal(received.tenantId, 'tenant-a');
});


test('persists approval resume authorization before re-entering the agent execution loop', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const context = new ExecutionContext({
    requestId: 'request-approval-resume-authorized',
    input: 'resume approved guarded write',
    executionId: 'execution-approval-resume-authorized',
    tenantId: 'tenant-a'
  });
  context.start();
  context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
  context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
  context.setPlan({
    intent: 'test.approval-resume-authorized',
    steps: [{ step: 1, tool: 'danger.write', input: {}, dependsOn: null }]
  });
  context.metadata.planRevision = 1;
  context.metadata.pendingStepInputs = { 1: { tool: 'danger.write', operationId: 'operation-approved-1' } };
  context.record('approval.challenge.persisted', {
    step: 1,
    planRevision: 1,
    operationId: 'operation-approved-1'
  });
  context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);
  const snapshot = context.snapshot();

  let authorizationCheckpoint = null;
  let executionStarted = false;
  let leaseReleases = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async ({ context: resumedContext }) => {
        executionStarted = true;
        assert.ok(authorizationCheckpoint, 'approval authorization must be durable before AgentLoop starts');
        const authorization = resumedContext.events.find(event => event.type === 'approval.resume.authorized');
        assert.ok(authorization);
        assert.equal(authorization.data.step, 1);
        assert.equal(authorization.data.operationId, 'operation-approved-1');
        resumedContext.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        resumedContext.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        return {
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ outcome: 'done' }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: {
      executions: {
        findById: async () => ({ ...snapshot, status: 'running' })
      },
      checkpoints: {
        findLatest: async () => ({ checkpointId: 'checkpoint-approval-resume', sequence: 2, snapshot }),
        acquireResumeLease: async () => ({ leaseId: 'lease-approval-resume' }),
        renewResumeLease: async () => ({ leaseId: 'lease-approval-resume' }),
        releaseResumeLease: async () => { leaseReleases += 1; }
      }
    },
    persistenceCoordinator: {
      persistExecution: async resumedContext => resumedContext.snapshot(),
      persistEvents: async () => [],
      checkpoint: async (resumedContext, mode, reason) => {
        if (reason === 'approval_resume_authorized') {
          authorizationCheckpoint = resumedContext.snapshot();
          assert.equal(mode, 'update');
          assert.equal(authorizationCheckpoint.status, 'running');
          assert.ok(authorizationCheckpoint.events.some(event => event.type === 'approval.resume.authorized'));
        }
        return {};
      }
    },
    approvalService: {
      findReusable: async () => ({ approvalId: 'approval-approved-1' })
    },
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  const result = await coordinator.resume('execution-approval-resume-authorized');

  assert.equal(result.resumed, true);
  assert.equal(result.execution.status, 'completed');
  assert.equal(executionStarted, true);
  assert.ok(authorizationCheckpoint);
  assert.equal(leaseReleases, 1);
});

test('resume returns durable cancellation when cancellation wins terminal completion commit', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const context = new ExecutionContext({
    requestId: 'request-resume-race',
    input: 'resume task',
    executionId: 'execution-resume-race',
    tenantId: 'tenant-a'
  });
  context.start();
  context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
  context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
  context.setPlan({
    intent: 'test.resume-race',
    steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }]
  });
  context.metadata.planRevision = 1;
  context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);

  const snapshot = context.snapshot();
  const writes = [];
  let releaseCount = 0;
  const durableCancelled = {
    ...snapshot,
    status: 'cancelled',
    cancellationRequested: true,
    cancellationReason: 'operator requested cancellation'
  };

  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async ({ context: resumedContext }) => {
        resumedContext.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        resumedContext.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        return {
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ outcome: 'done' }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: {
      executions: {
        findById: () => ({
          ...snapshot,
          status: 'running',
          cancellationRequested: false
        }),
        update: async (id, patch) => ({ ...durableCancelled, ...patch, status: 'cancelled' })
      },
      checkpoints: {
        findLatest: () => ({ checkpointId: 'checkpoint-race', sequence: 1, snapshot }),
        acquireResumeLease: async () => ({ leaseId: 'lease-race' }),
        renewResumeLease: async () => ({ leaseId: 'lease-race' }),
        releaseResumeLease: async () => { releaseCount += 1; },
        save: () => ({ checkpointId: 'checkpoint-cancelled' })
      },
      events: { appendMany: async () => [] }
    },
    persistenceCoordinator: {
      persistExecution: async (ctx) => {
        const persisted = ctx.snapshot();
        if (persisted.status === 'cancelled') {
          writes.push(persisted);
          return { ...durableCancelled, ...persisted };
        }
        return {
          ...persisted,
          status: 'running',
          cancellationRequested: true,
          cancellationReason: 'operator requested cancellation'
        };
      },
      persistEvents: async () => [],
      checkpoint: async () => ({})
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  const result = await coordinator.resume('execution-resume-race');

  assert.equal(result.resumed, false);
  assert.equal(result.reason, 'execution_cancelled');
  assert.equal(result.execution.status, 'cancelled');
  assert.equal(result.execution.cancellationRequested, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'cancelled');
  assert.equal(releaseCount, 1);
});


test('execute returns durable cancellation when cancellation wins terminal completion commit', async () => {
  const writes = [];
  let persistedEvents = [];
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test.execute-race', steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }] }
      })
    },
    agentExecutionCoordinator: {
      run: async ({ context }) => {
        context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);
        context.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        return {
          plan: { intent: 'test.execute-race', steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }] },
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ outcome: 'done' }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: {
      executions: {
        findById: () => ({ cancellationRequested: false }),
        update: async (id, patch) => ({ ...patch, status: patch.status })
      }
    },
    persistenceCoordinator: {
      persistExecution: async (context, mode) => {
        const snapshot = context.snapshot();
        if (mode === 'insert') return snapshot;
        if (snapshot.status === 'cancelled') {
          writes.push(snapshot);
          return snapshot;
        }
        return {
          ...snapshot,
          status: 'running',
          cancellationRequested: true,
          cancellationReason: 'operator requested cancellation'
        };
      },
      persistEvents: async (context) => {
        persistedEvents = context.events.slice();
        return persistedEvents;
      },
      checkpoint: async () => ({})
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  const result = await coordinator.execute('run the task', testExecutionOptions(coordinator));

  assert.equal(result.type, 'execution_cancelled');
  assert.equal(result.execution.status, 'cancelled');
  assert.equal(result.execution.cancellationRequested, true);
  assert.equal(result.execution.agentLifecycle, AgentState.LIFECYCLE.CANCELLED);
  assert.equal(persistedEvents.some(event => event.type === 'execution.completed'), false);
  assert.equal(persistedEvents.some(event => event.type === 'execution.cancelled'), true);
  assert.equal(writes.length, 1);
});


test('durable cancellation takes precedence over a concurrent tool failure', async () => {
  let recoveryCalls = 0;
  let persistedEvents = [];
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test.cancel-error-race', steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }] }
      })
    },
    agentExecutionCoordinator: {
      run: async ({ context }) => {
        context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);
        context.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        throw Object.assign(new Error('tool failed after cancellation'), { code: 'TOOL_FAILED' });
      }
    },
    recoveryCoordinator: { fail: async () => { recoveryCalls += 1; } },
    persistence: {
      executions: {
        findById: () => ({
          status: 'running',
          cancellationRequested: true,
          cancellationReason: 'operator requested cancellation'
        })
      }
    },
    persistenceCoordinator: {
      persistExecution: async (context, mode) => context.snapshot(),
      persistEvents: async (context) => {
        persistedEvents = context.events.slice();
        return persistedEvents;
      },
      checkpoint: async () => ({})
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  const result = await coordinator.execute('run the task', testExecutionOptions(coordinator));

  assert.equal(result.type, 'execution_cancelled');
  assert.equal(result.execution.status, 'cancelled');
  assert.equal(result.execution.cancellationRequested, true);
  assert.equal(recoveryCalls, 0);
  assert.equal(persistedEvents.some(event => event.type === 'execution.failed'), false);
  assert.equal(persistedEvents.some(event => event.type === 'execution.cancelled'), true);
});


test('resume refuses to execute when durable lease acquisition fails', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const context = new ExecutionContext({
    requestId: 'request-no-lease',
    input: 'must not run without lease',
    executionId: 'execution-no-lease',
    tenantId: 'tenant-a'
  });
  context.start();
  context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
  context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
  context.setPlan({
    intent: 'test.no-lease',
    steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }]
  });
  context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);

  let executionAttempts = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async () => {
        executionAttempts += 1;
        return {
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ outcome: 'done' }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: {
      executions: { findById: async () => null },
      checkpoints: {
        findLatest: async () => ({
          checkpointId: 'checkpoint-no-lease',
          sequence: 1,
          snapshot: context.snapshot(),
          snapshotSha256: null
        }),
        acquireResumeLease: async () => null
      }
    },
    persistenceCoordinator: {},
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  await assert.rejects(
    coordinator.resume('execution-no-lease'),
    error => error.code === 'CHECKPOINT_RESUME_LEASE_UNAVAILABLE'
  );
  assert.equal(executionAttempts, 0);
});


test('resume lease heartbeat renews during long-running execution and stops cleanly', async () => {
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {},
    recoveryCoordinator: {},
    persistence: null,
    persistenceCoordinator: {},
    quotaService: {},
    quotaPolicy: { toJSON: () => ({}) },
    maxInputChars: 100
  });
  let renewals = 0;
  const heartbeat = coordinator.createResumeLeaseHeartbeat(async () => {
    renewals += 1;
    await new Promise(resolve => setTimeout(resolve, 1));
  }, 5);

  await new Promise(resolve => setTimeout(resolve, 28));
  await heartbeat.stop();
  const stoppedCount = renewals;
  await new Promise(resolve => setTimeout(resolve, 15));

  assert.ok(stoppedCount >= 1, 'heartbeat should renew before a long tool call returns');
  assert.equal(renewals, stoppedCount, 'heartbeat must not renew after stop');
});

test('resume fails closed and releases a lease when renewal is unsupported', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const context = new ExecutionContext({
    requestId: 'request-no-renewal',
    input: 'must not run without renewable lease',
    executionId: 'execution-no-renewal',
    tenantId: 'tenant-a'
  });
  context.start();
  context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
  context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
  context.setPlan({
    intent: 'test.no-renewal',
    steps: [{ step: 1, tool: 'test.tool', input: {}, dependsOn: null }]
  });
  context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);

  let executionAttempts = 0;
  let releaseCount = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async () => { executionAttempts += 1; }
    },
    recoveryCoordinator: {},
    persistence: {
      executions: { findById: async () => null },
      checkpoints: {
        findLatest: async () => ({
          checkpointId: 'checkpoint-no-renewal',
          sequence: 1,
          snapshot: context.snapshot(),
          snapshotSha256: null
        }),
        acquireResumeLease: async () => ({ leaseId: 'lease-no-renewal' }),
        releaseResumeLease: async () => { releaseCount += 1; }
      }
    },
    persistenceCoordinator: {},
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  await assert.rejects(
    coordinator.resume('execution-no-renewal'),
    error => error.code === 'CHECKPOINT_RESUME_LEASE_RENEWAL_UNSUPPORTED'
  );
  assert.equal(executionAttempts, 0);
  assert.equal(releaseCount, 1);
});

test('resume fails closed before tool execution when a pending approval has no durable approved decision', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const context = new ExecutionContext({
    requestId: 'request-approval-required',
    input: 'perform guarded write',
    executionId: 'execution-approval-required',
    tenantId: 'tenant-a'
  });
  context.start();
  context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
  context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
  context.setPlan({
    intent: 'test.approval-required',
    steps: [{ step: 1, tool: 'danger.write', input: {}, dependsOn: null }]
  });
  context.metadata.planRevision = 1;
  context.metadata.pendingStepInputs = { 1: { approvalRequired: true } };
  context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);

  let executionAttempts = 0;
  let leaseReleases = 0;
  let recoveryFailures = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {
      run: async () => { executionAttempts += 1; }
    },
    recoveryCoordinator: { fail: async () => { recoveryFailures += 1; } },
    persistence: {
      executions: { findById: async () => null },
      checkpoints: {
        findLatest: async () => ({
          checkpointId: 'checkpoint-approval-required',
          sequence: 2,
          snapshot: context.snapshot(),
          snapshotSha256: null
        }),
        acquireResumeLease: async () => ({ leaseId: 'lease-approval-required' }),
        renewResumeLease: async () => ({ leaseId: 'lease-approval-required' }),
        releaseResumeLease: async () => { leaseReleases += 1; }
      }
    },
    persistenceCoordinator: {},
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    approvalService: {
      getApprovedForExecution: async () => null,
      findReusable: async () => null
    },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  await assert.rejects(
    coordinator.resume('execution-approval-required'),
    error => error.code === 'APPROVAL_NOT_APPROVED'
  );
  assert.equal(executionAttempts, 0, 'a guarded tool must not run before a durable approval decision');
  assert.equal(recoveryFailures, 0, 'missing approval must not convert a waiting execution into a failed execution');
  assert.equal(leaseReleases, 1, 'the resume lease must be released after fail-closed rejection');
});


test('rejects an inactive owner session before creating a durable execution', async () => {
  let persisted = false;
  let planned = false;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: { plan: async () => { planned = true; } },
    agentExecutionCoordinator: {},
    recoveryCoordinator: {},
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async () => { persisted = true; }
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000,
    ownerSessionAuthorizer: async () => false
  });

  await assert.rejects(
    coordinator.execute('run task', {
      ownerSessionContext: { sessionId: 'revoked-session' }
    }),
    error => error.code === 'OWNER_SESSION_REJECTED'
  );

  assert.equal(persisted, false);
  assert.equal(planned, false);
});

test('records only the verified owner session identity in execution metadata', async () => {
  let persistedMetadata = null;
  let authorizedSessionId = null;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {},
    recoveryCoordinator: {},
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async context => {
        persistedMetadata = { ...context.metadata };
        throw new Error('stop after metadata assertion');
      }
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000,
    ownerSessionAuthorizer: async sessionId => {
      authorizedSessionId = sessionId;
      return sessionId === 'active-session';
    }
  });

  await assert.rejects(
    coordinator.execute('run task', testExecutionOptions(coordinator, {
      ownerSessionContext: { sessionId: 'active-session' }
    })),
    /stop after metadata assertion/
  );

  assert.equal(authorizedSessionId, 'active-session');
  assert.equal(persistedMetadata.ownerSessionId, 'active-session');
  assert.equal(Object.hasOwn(persistedMetadata, 'csrfToken'), false);
});


test('cancels before the next tool step when the owner session is revoked mid-execution', async () => {
  let sessionChecks = 0;
  let toolRuns = 0;
  let observedReason = null;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test.owner-session-revocation', steps: [{ step: 1, tool: 'test.tool' }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool' }] }
      })
    },
    agentExecutionCoordinator: {
      run: async args => {
        const revoked = await args.isCancellationRequested();
        observedReason = args.cancellationReason;
        if (revoked) {
          throw Object.assign(new Error('owner session revoked'), {
            code: 'EXECUTION_CANCELLATION_REQUESTED'
          });
        }
        toolRuns += 1;
        throw new Error('tool should not run');
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async () => {},
      checkpoint: async () => {},
      persistEvents: async () => {}
    },
    quotaService: {
      assertTenant: () => {},
      assertInputSize: () => {}
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000,
    ownerSessionAuthorizer: async () => {
      sessionChecks += 1;
      return sessionChecks === 1;
    }
  });

  const result = await coordinator.execute('run task', testExecutionOptions(coordinator, {
    ownerSessionContext: { sessionId: 'session-revoked-after-admission' }
  }));

  assert.equal(result.type, 'execution_cancelled');
  assert.equal(sessionChecks, 2);
  assert.equal(toolRuns, 0);
  assert.equal(observedReason, 'Owner session is no longer active');
});


test('rejects a revoked owner session before loading a resumable checkpoint', async () => {
  let checkpointReads = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: {},
    recoveryCoordinator: {},
    persistence: {
      checkpoints: {
        findLatest: async () => {
          checkpointReads += 1;
          return null;
        }
      }
    },
    persistenceCoordinator: {},
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    maxInputChars: 1000,
    ownerSessionAuthorizer: async () => false
  });

  await assert.rejects(
    coordinator.resume('execution-pending-approval', {
      ownerSessionContext: { sessionId: 'revoked-before-resume' }
    }),
    error => error.code === 'OWNER_SESSION_REJECTED'
  );

  assert.equal(checkpointReads, 0);
});


test('rejects approval challenges that claim a tenant different from the active execution tenant', async () => {
  let approvalIssueCalls = 0;
  let checkpointCalls = 0;
  let eventPersistenceCalls = 0;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test.cross-tenant-approval', steps: [{ step: 1, tool: 'test.tool' }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool' }] }
      })
    },
    agentExecutionCoordinator: {
      run: async ({ context }) => {
        throw Object.assign(new Error('approval required'), {
          code: 'APPROVAL_REQUIRED',
          executionContext: {
            executionId: context.executionId,
            step: 1,
            planRevision: 1,
            tool: 'test.tool',
            capability: 'workspace.write',
            tenantId: 'tenant-b',
            input: {}
          }
        });
      }
    },
    recoveryCoordinator: { fail: async () => { throw new Error('recovery must not run'); } },
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async () => ({}),
      checkpoint: async () => { checkpointCalls += 1; },
      persistEvents: async () => { eventPersistenceCalls += 1; }
    },
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    approvalService: {
      issue: async () => {
        approvalIssueCalls += 1;
        return { approvalId: 'must-not-be-issued' };
      }
    },
    tenantId: 'tenant-a',
    maxInputChars: 1000
  });

  await assert.rejects(
    coordinator.execute('perform guarded action', testExecutionOptions(coordinator)),
    error => error.code === 'APPROVAL_TENANT_MISMATCH' && error.statusCode === 403
  );

  assert.equal(approvalIssueCalls, 0, 'no approval may be issued into another tenant');
  assert.equal(checkpointCalls, 0, 'mismatched approval metadata must be rejected before checkpointing');
  assert.equal(eventPersistenceCalls, 0, 'mismatched approval metadata must be rejected before event persistence');
});


test('preserves the owner persistence principal when cancellation wins after failure recovery', async () => {
  const { persistencePrincipal: principal } = testExecutionOptions({ tenantId: 'tenant-a', userId: 'owner-a' });
  let insertedUserId;
  let lookupCount = 0;
  const lookupOptions = [];
  const persistCalls = [];
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test.recovery-cancellation', steps: [{ step: 1, tool: 'test.tool' }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool' }] }
      })
    },
    agentExecutionCoordinator: {
      run: async () => { throw Object.assign(new Error('tool failed'), { code: 'TOOL_FAILED' }); }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: {
      executions: {
        findById: async (_id, options) => {
          lookupOptions.push(options);
          lookupCount += 1;
          if (lookupCount === 1) return null;
          return {
            executionId: 'execution-owner-recovery-race',
            tenantId: 'tenant-a',
            userId: 'owner-a',
            status: 'cancelled',
            cancellationRequested: true,
            cancellationReason: 'owner requested cancellation'
          };
        }
      }
    },
    persistenceCoordinator: {
      persistExecution: async (context, mode, receivedPrincipal) => {
        if (mode === 'insert') {
          insertedUserId = context.userId;
          return context.snapshot();
        }
        persistCalls.push(['execution', mode, receivedPrincipal]);
        return { status: 'cancelled', cancellationRequested: true };
      },
      persistEvents: async (_context, receivedPrincipal) => {
        persistCalls.push(['events', receivedPrincipal]);
        return [];
      },
      checkpoint: async (_context, _mode, _reason, receivedPrincipal) => {
        persistCalls.push(['checkpoint', receivedPrincipal]);
        return {};
      }
    },
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'runtime-default',
    workspaceId: 'workspace-a',
    maxInputChars: 1000
  });

  const service = new AgentService({
    tenantId: coordinator.tenantId,
    execute: coordinator.execute.bind(coordinator)
  });
  const result = await service.execute('run task', { persistencePrincipal: principal });
  assert.equal(insertedUserId, principal.userId);

  assert.equal(result.type, 'execution_cancelled');
  assert.equal(lookupCount, 2);
  assert.strictEqual(lookupOptions[1].persistencePrincipal, principal);
  assert.deepEqual(persistCalls.map(call => call[0]), ['execution', 'events', 'checkpoint']);
  for (const call of persistCalls) assert.strictEqual(call[call.length - 1], principal);
});



function createResumeCheckpoint({ tenantId = 'tenant-a', userId = 'owner-a', executionId = 'execution-resume-identity' } = {}) {
  return {
    checkpointId: 'checkpoint-' + executionId,
    sequence: 3,
    snapshotSha256: null,
    snapshot: {
      executionId,
      requestId: 'request-' + executionId,
      goalId: 'goal-' + executionId,
      tenantId,
      userId,
      workspaceId: 'workspace-a',
      metadata: { tenantId, userId, workspaceId: 'workspace-a', planRevision: 1 },
      input: 'resume a safe task',
      status: 'running',
      plan: { intent: 'test.resume-identity', steps: [{ step: 1, tool: 'test.tool' }] },
      events: []
    }
  };
}

async function assertResumeIdentityMismatch({ checkpoint, expectedCode, expectedQuotaTenant, expectedQuotaInputChecks }) {
  const principal = createPersistencePrincipal({
    tenantId: 'tenant-a',
    ownerId: 'owner-a',
    sessionId: 'active-owner-session'
  });
  const calls = {
    checkpointReads: 0,
    executionLookups: 0,
    checkpointWrites: 0,
    leaseAcquisitions: 0,
    eventWrites: 0,
    toolRuns: 0,
    quotaTenant: null,
    quotaInputChecks: 0,
    checkpointOptions: null
  };

  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {},
    agentExecutionCoordinator: { run: async () => { calls.toolRuns += 1; } },
    recoveryCoordinator: { fail: async () => { throw new Error('recovery must not run'); } },
    persistence: {
      checkpoints: {
        findLatest: async (_executionId, options) => {
          calls.checkpointReads += 1;
          calls.checkpointOptions = options;
          return checkpoint;
        },
        save: async () => { calls.checkpointWrites += 1; },
        acquireResumeLease: async () => {
          calls.leaseAcquisitions += 1;
          return { leaseId: 'must-not-acquire' };
        }
      },
      executions: {
        findById: async () => {
          calls.executionLookups += 1;
          return null;
        }
      }
    },
    persistenceCoordinator: {
      persistExecution: async () => {},
      persistEvents: async () => { calls.eventWrites += 1; },
      checkpoint: async () => { calls.checkpointWrites += 1; }
    },
    quotaService: {
      assertTenant: tenantId => { calls.quotaTenant = tenantId; },
      assertInputSize: () => { calls.quotaInputChecks += 1; }
    },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'owner-a',
    workspaceId: 'workspace-a',
    maxInputChars: 1000,
    ownerSessionAuthorizer: async sessionId => sessionId === principal.sessionId
  });

  await assert.rejects(
    coordinator.resume('execution-resume-identity', {
      ownerSessionContext: { sessionId: principal.sessionId },
      persistencePrincipal: principal
    }),
    error => error.code === expectedCode
  );

  assert.equal(calls.checkpointReads, 1);
  assert.deepEqual(calls.checkpointOptions, { tenantId: 'tenant-a', persistencePrincipal: principal });
  assert.equal(calls.quotaTenant, expectedQuotaTenant);
  assert.equal(calls.quotaInputChecks, expectedQuotaInputChecks);
  assert.equal(calls.executionLookups, 0, 'identity mismatch must be rejected before durable execution lookup');
  assert.equal(calls.checkpointWrites, 0, 'identity mismatch must not rewrite a checkpoint');
  assert.equal(calls.leaseAcquisitions, 0, 'identity mismatch must not acquire a resume lease');
  assert.equal(calls.eventWrites, 0, 'identity mismatch must not persist events');
  assert.equal(calls.toolRuns, 0, 'identity mismatch must never resume tool execution');
}

test('restored checkpoints cannot cross owner or tenant boundaries before durable side effects', async () => {
  await assertResumeIdentityMismatch({
    checkpoint: createResumeCheckpoint({ userId: 'owner-b' }),
    expectedCode: 'PERSISTENCE_PRINCIPAL_MISMATCH',
    expectedQuotaTenant: null,
    expectedQuotaInputChecks: 0
  });

  await assertResumeIdentityMismatch({
    checkpoint: createResumeCheckpoint({ tenantId: 'tenant-b', userId: 'owner-a' }),
    expectedCode: 'TENANT_CONTEXT_MISMATCH',
    expectedQuotaTenant: 'tenant-b',
    expectedQuotaInputChecks: 1
  });
});


test('uses the reserved execution identity as the durable ExecutionContext identity', async () => {
  let observedExecutionId = null;
  const coordinator = new RequestExecutionCoordinator({
    agentOrchestrator: {
      plan: async () => ({
        plan: { intent: 'test', steps: [{ step: 1, tool: 'test.tool' }] },
        validation: { valid: true, steps: [{ step: 1, tool: 'test.tool' }] }
      })
    },
    agentExecutionCoordinator: {
      run: async ({ context, plan }) => {
        observedExecutionId = context.executionId;
        context.transitionAgentTo(AgentState.LIFECYCLE.VALIDATING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EXECUTING);
        context.transitionAgentTo(AgentState.LIFECYCLE.OBSERVING);
        context.transitionAgentTo(AgentState.LIFECYCLE.EVALUATING);
        return {
          plan,
          loopResult: { result: { ok: true }, evaluation: { success: true } },
          replanningDecision: { toJSON: () => ({ replanned: false }) }
        };
      }
    },
    recoveryCoordinator: { fail: async () => {} },
    persistence: null,
    persistenceCoordinator: {
      persistExecution: async () => null,
      persistEvents: async () => []
    },
    quotaService: { assertTenant: () => {}, assertInputSize: () => {} },
    quotaPolicy: { toJSON: () => ({}) },
    tenantId: 'tenant-a',
    userId: 'owner-a',
    workspaceId: 'workspace-a',
    maxInputChars: 1000
  });

  const result = await coordinator.execute('execute one operation', testExecutionOptions(coordinator, {
    executionId: 'reserved-execution-identity-0001'
  }));
  assert.equal(observedExecutionId, 'reserved-execution-identity-0001');
  assert.equal(result.execution.executionId, 'reserved-execution-identity-0001');
});


test('project-change approval summary discloses that the before-image digest is not a concurrency lock', () => {
  const summary = RequestExecutionCoordinator.createApprovalSummary('project.execute_change', {
    proposals: [{
      action: 'update',
      path: 'src/example.js',
      content: 'new content',
      expectedContentSha256: 'a'.repeat(64)
    }]
  });

  assert.match(summary.reviewNotice, /لا تقفل الملف/);
  assert.match(summary.reviewNotice, /لا توجد حتى الآن آلية قفل عابرة للعمليات/);
});


test('project-change approval summary rejects malformed hashes instead of truncating them into valid prefixes', () => {
  const summary = RequestExecutionCoordinator.createApprovalSummary('project.execute_change', {
    proposals: [{
      action: 'update',
      path: 'src/example.js',
      content: 'new content',
      expectedContentSha256: 'a'.repeat(64) + 'trailing-data'
    }]
  });

  assert.equal(summary.changes[0].expectedContentSha256, null);
});
