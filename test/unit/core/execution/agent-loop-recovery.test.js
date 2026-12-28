const test = require('node:test');
const assert = require('node:assert/strict');

const AgentLoop = require('../../../../src/core/execution/agent-loop');
const ExecutionContext = require('../../../../src/core/execution/execution-context');

function plan() {
  return {
    intent: 'recovery.test',
    confidence: 1,
    steps: [
      {
        step: 1,
        tool: 'external.side.effect',
        input: { value: 'once' }
      }
    ]
  };
}

function toolRegistry(counter) {
  const tool = {
    name: 'external.side.effect',
    retryable: false
  };

  return {
    has(name) {
      return name === tool.name;
    },
    get(name) {
      assert.equal(name, tool.name);
      return tool;
    },
    async execute(name, input, executionContext) {
      assert.equal(name, tool.name);
      counter.count += 1;
      counter.contexts ||= [];
      counter.contexts.push({
        operationId: executionContext?.operationId,
        idempotencyKey: executionContext?.idempotencyKey,
        tenantId: executionContext?.tenantId
      });
      return { ok: true, input };
    }
  };
}

function crashableIdempotencyRepository() {
  const records = new Map();
  let crashOnComplete = true;

  return {
    records,
    begin(args) {
      const key = args.operationId;
      const existing = records.get(key);
      if (existing) {
        return { created: false, key, record: { ...existing } };
      }

      const record = {
        key,
        tenantId: args.tenantId,
        executionId: args.executionId,
        step: args.step,
        tool: args.tool,
        planRevision: args.planRevision,
        operationId: args.operationId,
        status: 'running',
        result: null,
        error: null,
        startedAt: new Date().toISOString(),
        completedAt: null
      };
      records.set(key, record);
      return { created: true, key, record: { ...record } };
    },
    findByKey(key) {
      const record = records.get(key);
      return record ? { ...record } : null;
    },
    complete(key, result) {
      const record = records.get(key);
      if (!record) return null;

      if (crashOnComplete) {
        crashOnComplete = false;
        const error = new Error('simulated process crash after external side effect');
        error.code = 'SIMULATED_CRASH';
        throw error;
      }

      record.status = 'completed';
      record.result = result;
      record.completedAt = new Date().toISOString();
      records.set(key, record);
      return { ...record };
    },
    fail() {
      // The simulated crash happens before the process can durably mark
      // the operation failed, leaving the authoritative operation as RUNNING.
      return records.values().next().value || null;
    },
    setCrashOnComplete(value) {
      crashOnComplete = value;
    }
  };
}

test('crash after external side effect never blindly replays an unknown operation', async () => {
  const repository = crashableIdempotencyRepository();
  const counter = { count: 0 };
  const loop = new AgentLoop({
    toolRegistry: toolRegistry(counter),
    idempotencyRepository: repository
  });

  const firstContext = new ExecutionContext({
    requestId: 'recovery-1',
    input: 'execute once',
    executionId: 'execution-recovery-1'
  });
  firstContext.start();
  firstContext.setPlan(plan());

  await assert.rejects(
    loop.run({
      plan: plan(),
      context: firstContext,
      runtimeContext: {
        planRevision: 1
      }
    }),
    error => error.code === 'SIMULATED_CRASH'
  );

  assert.equal(counter.count, 1);
  assert.match(counter.contexts[0].operationId, /^[a-f0-9]{64}$/);
  assert.match(counter.contexts[0].idempotencyKey, /^[a-f0-9]{64}$/);
  assert.notEqual(counter.contexts[0].idempotencyKey, counter.contexts[0].operationId);
  assert.equal(counter.contexts[0].tenantId, 'local');
  assert.equal(
    [...repository.records.values()][0].status,
    'running'
  );

  const restored = ExecutionContext.restore(
    firstContext.snapshot()
  );

  await assert.rejects(
    loop.run({
      plan: plan(),
      context: restored,
      runtimeContext: {
        planRevision: 1
      }
    }),
    error => error.code === 'IDEMPOTENCY_OPERATION_UNKNOWN'
  );

  assert.equal(
    counter.count,
    1,
    'recovery must not execute the external side effect again'
  );
});

test('reconciliation completes a persisted operation without replaying the external side effect', async () => {
  const repository = crashableIdempotencyRepository();
  const counter = { count: 0 };
  const authorization = {
    approvalService: {
      consumed: 0,
      consume() {
        this.consumed += 1;
        return true;
      }
    },
    assertAuthorized() {
      return {
        allowed: true,
        capability: 'external.side_effect',
        risk: 'high',
        requiresApproval: true,
        approval: { approvalId: 'approval-1' }
      };
    }
  };

  const loop = new AgentLoop({
    toolRegistry: toolRegistry(counter),
    authorizationService: authorization,
    idempotencyRepository: repository
  });

  const firstContext = new ExecutionContext({
    requestId: 'recovery-2',
    input: 'execute once',
    executionId: 'execution-recovery-2'
  });
  firstContext.start();
  firstContext.setPlan(plan());

  await assert.rejects(
    loop.run({
      plan: plan(),
      context: firstContext,
      runtimeContext: {
        planRevision: 1,
        approval: { approvalId: 'approval-1' },
        onCheckpoint: async ({ reason, approvalConsumption }) => {
          if (reason !== 'step_started') return;
          assert.equal(approvalConsumption.approvalId, 'approval-1');
          assert.equal(authorization.approvalService.consume(), true);
          return { approvalConsumed: true };
        }
      }
    }),
    error => error.code === 'SIMULATED_CRASH'
  );

  assert.equal(counter.count, 1);
  assert.equal(authorization.approvalService.consumed, 1);

  // Model the durable checkpoint captured at step start immediately
  // before the process disappeared. The in-memory crash handler is not
  // part of the persisted state after a real process termination.
  firstContext.steps[0].status = 'running';

  const restored = ExecutionContext.restore(
    firstContext.snapshot()
  );

  const result = await loop.run({
    plan: plan(),
    context: restored,
    runtimeContext: {
      planRevision: 1,
      approval: { approvalId: 'approval-1' },
      reconcileOperation: async ({ operationId }) => ({
        status: 'completed',
        result: {
          reconciled: true,
          operationId
        }
      })
    }
  });

  assert.equal(result.status, 'done');
  assert.equal(counter.count, 1);
  assert.equal(
    authorization.approvalService.consumed,
    1,
    'a recovered operation must not consume the approval again'
  );
  assert.equal(
    [...repository.records.values()][0].status,
    'completed'
  );
});


test('logical operation identity is isolated across tenants even when execution IDs collide', async () => {
  const counter = { count: 0 };
  const loop = new AgentLoop({ toolRegistry: toolRegistry(counter) });
  const operationIds = [];

  for (const tenantId of ['tenant-a', 'tenant-b']) {
    const context = new ExecutionContext({
      requestId: 'shared-request',
      input: 'execute once per tenant',
      executionId: 'shared-execution-id',
      tenantId
    });
    context.start();
    context.setPlan(plan());

    const result = await loop.run({
      plan: plan(),
      context,
      runtimeContext: { tenantId, planRevision: 1 }
    });

    assert.equal(result.status, 'done');
    operationIds.push(counter.contexts.at(-1).operationId);
    assert.equal(counter.contexts.at(-1).tenantId, tenantId);
  }

  assert.equal(counter.count, 2);
  assert.notEqual(operationIds[0], operationIds[1]);
});

// These are controlled loop/ledger fixtures, not evidence of actual project mutation.
for (const kind of ['rolled_back', 'unknown']) {
  for (const path of ['fresh', 'reuse', 'reconcile']) {
    test('project outcome ' + kind + ' prevents dependent execution via ' + path, async () => {
      const crypto = require('node:crypto');
      const repository = crashableIdempotencyRepository();
      repository.setCrashOnComplete(false);
      let calls = 0;
      let reconciles = 0;
      let savedStart = null;
      const projectPlan = { intent: 'project.execute_change', steps: [
        { step: 1, tool: 'project.execute_change', input: { fixture: true } },
        { step: 2, tool: 'dependent.fixture', input: {}, dependsOn: 1 }
      ] };
      const makeResult = ({ operationId, tenantId }) => kind === 'rolled_back' ? {
        status: 'failed', verification: { status: 'failed', failed: 1 },
        rollback: { rolledBack: true, restored: [] },
        projectOutcome: { kind, receiptRef: crypto.createHash('sha256').update(tenantId + '\0' + operationId).digest('hex') }
      } : { status: 'rollback-failed', projectOutcome: { kind } };
      const registry = {
        has: () => true,
        get: name => ({ name, retryable: false }),
        async execute(name, input, context) {
          assert.equal(name, 'project.execute_change', 'dependent must not run');
          calls += 1;
          return makeResult(context);
        }
      };
      const loop = new AgentLoop({ toolRegistry: registry, idempotencyRepository: repository });
      const context = new ExecutionContext({ requestId: 'project-fixture', executionId: 'project-' + kind + '-' + path,
        tenantId: 'local', input: 'fixture only' });
      context.start();
      context.setPlan(projectPlan);
      const expectedCode = kind === 'rolled_back' ? 'PROJECT_EXECUTION_ROLLED_BACK' : 'PROJECT_EXECUTION_OUTCOME_UNKNOWN';
      await assert.rejects(loop.run({ plan: projectPlan, context, runtimeContext: {
        tenantId: 'local',
        onCheckpoint: async ({ reason }) => {
          if (reason === 'step_started') savedStart = JSON.parse(JSON.stringify(context.snapshot()));
        }
      } }), error => error.code === expectedCode);
      assert.equal(calls, 1);
      assert.equal(context.steps[0].status, 'failed');
      assert.equal(context.observations[0].success, false);
      assert.equal(context.metadata.projectOutcome.kind, kind);
      assert.ok(context.events.some(event => event.type === 'execution.step.failed'));
      assert.ok(!context.events.some(event => event.type === 'execution.step.completed'));
      const record = [...repository.records.values()][0];
      assert.equal(record.status, 'completed', 'terminal operation is not eligible for replay');
      assert.equal(record.result.projectOutcome.kind, kind);
      if (path === 'fresh') return;
      assert.ok(savedStart, 'fixture captures pre-invocation checkpoint');
      const priorResult = JSON.stringify(record.result);
      if (path === 'reconcile') {
        // Model process loss after receipt but before terminal idempotency write.
        record.status = 'running'; record.result = null;
      }
      const restored = ExecutionContext.restore(savedStart);
      await assert.rejects(loop.run({ plan: projectPlan, context: restored, runtimeContext: {
        tenantId: 'local',
        reconcileOperation: async ({ operationId }) => {
          reconciles += 1;
          return { status: 'completed', result: makeResult({ operationId, tenantId: 'local' }) };
        }
      } }), error => error.code === expectedCode);
      assert.equal(calls, 1, 'restart must not invoke mutation');
      assert.equal(reconciles, path === 'reconcile' ? 1 : 0);
      assert.equal(restored.steps[0].status, 'failed');
      assert.equal(restored.observations[0].success, false);
      assert.equal(record.status, 'completed');
      assert.equal(JSON.stringify(record.result), priorResult);
    });
  }
}

test('active legacy completed project checkpoint without typed proof stops without mutation or dependent replay', async () => {
  const registry = {
    has: () => true, get: name => ({ name, retryable: false }),
    execute: async () => assert.fail('legacy active checkpoint must not execute any tool')
  };
  const projectPlan = { intent: 'project.execute_change', steps: [
    { step: 1, tool: 'project.execute_change', input: {} },
    { step: 2, tool: 'dependent.fixture', input: {}, dependsOn: 1 }
  ] };
  const context = new ExecutionContext({ requestId: 'legacy-active', executionId: 'legacy-active',
    input: 'fixture', tenantId: 'local' });
  context.start();
  context.setPlan(projectPlan);
  context.startStep({ step: 1, planRevision: 1, operationId: 'legacy-operation', tool: 'project.execute_change' });
  context.completeStep({ step: 1, planRevision: 1, tool: 'project.execute_change',
    result: { status: 'verified', verification: { status: 'passed', failed: 0 } } });
  const restored = ExecutionContext.restore(context.snapshot());
  await assert.rejects(new AgentLoop({ toolRegistry: registry }).run({
    plan: projectPlan, context: restored, runtimeContext: { tenantId: 'local' }
  }), error => error.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN');
  assert.equal(restored.metadata.projectOutcome.kind, 'unknown');
  assert.equal(restored.steps[0].status, 'failed');
  assert.equal(restored.observations.at(-1).success, false);
});

test('project verification receipt reference must match the operation identity', async () => {
  let calls = 0;
  const registry = {
    has: () => true, get: name => ({ name, retryable: false }),
    async execute() {
      calls += 1;
      return { status: 'verified', verification: { status: 'passed', failed: 0 },
        projectOutcome: { kind: 'verified', receiptRef: 'a'.repeat(64) } };
    }
  };
  const context = new ExecutionContext({ requestId: 'mismatch', executionId: 'mismatch', input: 'fixture', tenantId: 'local' });
  const projectPlan = { intent: 'project.execute_change', steps: [{ step: 1, tool: 'project.execute_change', input: {} }] };
  context.start(); context.setPlan(projectPlan);
  await assert.rejects(new AgentLoop({ toolRegistry: registry }).run({ plan: projectPlan, context,
    runtimeContext: { tenantId: 'local' } }), error => error.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN');
  assert.equal(calls, 1);
  assert.deepEqual(context.metadata.projectOutcome, { kind: 'unknown' });
});

for (const code of ['CIRCUIT_OPEN', 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED', 'ACTION_AUDIT_UNAVAILABLE',
  'PROJECT_CHANGE_PROPOSAL_INVALID', 'EXECUTION_CANCELLATION_REQUESTED', 'CHECKPOINT_RESUME_LEASE_LOST', 'RECOVERY_REQUIRED_FIXTURE']) {
  test('project pre-intent/control error keeps original code: ' + code, async () => {
    const repository = crashableIdempotencyRepository();
    repository.setCrashOnComplete(false);
    let invokes = 0;
    const error = Object.assign(new Error('controlled sentinel'), { code });
    if (code === 'RECOVERY_REQUIRED_FIXTURE') error.recoveryRequired = true;
    const loop = new AgentLoop({ idempotencyRepository: repository, toolRegistry: {
      has: () => true, get: name => ({ name, retryable: false }),
      async execute() { invokes += 1; throw error; }
    } });
    if (code === 'CIRCUIT_OPEN') loop.retryExecutor.execute = async () => { throw error; };
    const projectPlan = { intent: 'project.execute_change', steps: [{ step: 1, tool: 'project.execute_change', input: {} }] };
    const context = new ExecutionContext({ requestId: code, executionId: code, input: 'fixture', tenantId: 'local' });
    context.start(); context.setPlan(projectPlan);
    await assert.rejects(loop.run({ plan: projectPlan, context, runtimeContext: { tenantId: 'local' } }), caught => caught === error);
    assert.equal(invokes, code === 'CIRCUIT_OPEN' ? 0 : 1);
    assert.notEqual([...repository.records.values()][0].status, 'completed');
    assert.equal(context.metadata.projectOutcome, undefined);
  });
}

for (const state of ['running','unknown']) {
  test('project reconciliation conflict preserves ' + state + ' reservation and original diagnostic', async () => {
    const repository = crashableIdempotencyRepository();
    const projectPlan = { intent: 'project.execute_change', steps: [{ step: 1, tool: 'project.execute_change', input: {} }] };
    const context = new ExecutionContext({ requestId: state, executionId: 'conflict-' + state, input: 'fixture', tenantId: 'local' });
    context.start(); context.setPlan(projectPlan);
    let invoked = 0;
    let checkpoint;
    const loop = new AgentLoop({ idempotencyRepository: repository, toolRegistry: {
      has: () => true, get: name => ({ name, retryable: false }),
      async execute() { invoked += 1; return {status:'rollback-failed',projectOutcome:{kind:'unknown'}}; }
    } });
    await assert.rejects(loop.run({ plan: projectPlan, context, runtimeContext: {
      tenantId: 'local', onCheckpoint: async ({reason}) => { if (reason === 'step_started') checkpoint = JSON.parse(JSON.stringify(context.snapshot())); }
    }}), error => error.code === 'SIMULATED_CRASH');
    const record = [...repository.records.values()][0];
    record.status = state;
    const before = JSON.stringify(record);
    const restored = ExecutionContext.restore(checkpoint);
    await assert.rejects(loop.run({ plan:projectPlan,context:restored,runtimeContext:{
      tenantId:'local', reconcileOperation:async()=>({status:'conflict',reason:'operation_outcome_unknown'})
    }}), error => error.code === 'IDEMPOTENCY_RECONCILIATION_CONFLICT');
    assert.equal(JSON.stringify(record), before);
    assert.equal(invoked,1);
    assert.ok(restored.events.some(event => event.type === 'idempotency.reconciliation_conflict' && event.data.reason === 'operation_outcome_unknown'));
  });
}

test('trusted post-intent receipt ambiguity is terminal unknown without retry', async () => {
  const error = Object.assign(new Error('private simulated receipt fault'), { code: 'RECEIPT_STORAGE_UNAVAILABLE' });
  require('../../../../src/core/execution/project-outcome').markReceiptAmbiguity(error);
  let calls = 0;
  const loop = new AgentLoop({ toolRegistry: {
    has: () => true, get: name => ({name, retryable: false}),
    async execute() { calls += 1; throw error; }
  }});
  const p = { intent:'project.execute_change',steps:[{step:1,tool:'project.execute_change',input:{}}] };
  const context = new ExecutionContext({requestId:'receipt-fault',executionId:'receipt-fault',input:'fixture',tenantId:'local'});
  context.start(); context.setPlan(p);
  await assert.rejects(loop.run({plan:p,context,runtimeContext:{tenantId:'local'}}), failure =>
    failure.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && !failure.message.includes('private'));
  assert.equal(calls,1);
  assert.deepEqual(context.metadata.projectOutcome,{kind:'unknown'});
  const record = [...loop.idempotencyStore.records.values()][0];
  assert.equal(record.status,'completed');
  assert.deepEqual(record.result,{projectOutcome:{kind:'unknown'}});
});
