const test = require('node:test');
const { testExecutionOptions } = require('../helpers/execution-principal');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AgentRegistry = require('../../src/core/agent/boundary/agent-registry');
const { registerDefaultAgents } = require('../../src/core/agent/catalog/default-agents');
const PlannerService = require('../../src/application/planner/planner.service');
const PlanValidator = require('../../src/core/planning/validation/plan-validator');
const Replanner = require('../../src/core/planning/replanning/replanner');
const DecisionEngine = require('../../src/core/agent/decision/decision-engine');
const RecoveryEngine = require('../../src/core/agent/recovery/recovery-engine');
const AgentOrchestrator = require('../../src/core/agent/orchestrator/agent-orchestrator');
const ToolRegistry = require('../../src/core/tools/tool.registry');
const OrientRuntime = require('../../src/core/runtime/orient-runtime');
const createProjectTools = require('../../src/application/tools/project.tools');
const CapabilityMapper = require('../../src/core/agent/capability/capability-mapper');
const PolicyEngine = require('../../src/core/agent/policy/policy-engine');
const AuthorizationService = require('../../src/core/agent/authorization/authorization-service');
const ApprovalService = require('../../src/core/agent/approval/approval-service');
const JsonPersistence = require('../../src/infrastructure/persistence/json-persistence');
const verifiedJsonPersistenceCapabilities = require('../helpers/json-persistence-capabilities');
const { skipIfOsSandboxUnavailable } = require('../helpers/os-sandbox-availability');
const ProjectOperationReceiptStore = require('../../src/infrastructure/execution/project-operation-receipt-store');

function createRuntime(root, { persistence: persisted = null, projectPolicy = {} } = {}) {
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  if (!fs.existsSync(path.join(root, 'AGENT.md'))) fs.writeFileSync(path.join(root, 'AGENT.md'), '# mission fixture\n');
  const persistence = persisted || new JsonPersistence({ rootDir: path.join(root, '.orient-state') });
  const persistenceCapabilities = verifiedJsonPersistenceCapabilities(persistence);
  const registry = new AgentRegistry();
  registerDefaultAgents(registry);

  const agentDataRoot = path.join(path.dirname(root), path.basename(root) + '.orient-agent-data');
  fs.mkdirSync(agentDataRoot, { recursive: true, mode: 0o700 });
  const operationReceiptStore = new ProjectOperationReceiptStore({
    directory: path.join(agentDataRoot, 'project-operation-receipts')
  });
  const toolRegistry = new ToolRegistry();
  for (const tool of createProjectTools({
    projectRoot: root,
    policy: projectPolicy,
    operationReceiptStore
  })) {
    toolRegistry.register(tool);
  }

  const orchestrator = new AgentOrchestrator({
    planner: new PlannerService(),
    planValidator: new PlanValidator({ maxSteps: 5, toolRegistry }),
    replanner: new Replanner({ maxReplans: 1 }),
    decisionEngine: new DecisionEngine(),
    recoveryEngine: new RecoveryEngine()
  });

  const approvals = new ApprovalService({
    repository: persistence.approvals, tenantId: 'tenant-mission-8', decisionAuthorizer: async () => true
  });
  const authorizationService = new AuthorizationService({
    capabilityMapper: new CapabilityMapper({
      mappings: {
        'project.audit': 'workspace.read',
        'project.propose_changes': 'workspace.read',
        'project.execute_change': 'workspace.write'
      }
    }),
    capabilityPolicy: new PolicyEngine({
      capabilities: ['workspace.read', 'workspace.write'],
      riskByCapability: { 'workspace.read': 'low', 'workspace.write': 'high' }
    }),
    approvalService: approvals
  });

  return new OrientRuntime({
    toolRegistry,
    agentOrchestrator: orchestrator,
    authorizationService,
    approvalService: approvals,
    persistence,
    persistenceCapabilities,
    tenantId: 'tenant-mission-8',
    agentRegistry: registry
  });
}

async function approveChallenge(runtime) {
  const executionOptions = testExecutionOptions(runtime);
  let challenge;
  await assert.rejects(
    runtime.execute('حلل المشروع واكتشف مشكلة واقترح تغييرًا آمنًا ثم نفذ التغيير وتحقق منه', executionOptions),
    error => {
      assert.equal(error.code, 'APPROVAL_REQUIRED');
      challenge = error.executionContext;
      return true;
    }
  );

  assert.equal(challenge.tool, 'project.execute_change');
  assert.equal(challenge.capability, 'workspace.write');
  assert.equal(challenge.agentId, 'PROJECT_BUILDER_AGENT');
  assert.match(challenge.operationId, /^[a-f0-9]{64}$/);

  assert.ok(challenge.approvalId, 'the runtime must persist the approval challenge');
  const approval = { approvalId: challenge.approvalId };
  await runtime.approvalService.decide({
    approvalId: approval.approvalId,
    executionId: challenge.executionId,
    decision: 'approved',
    actorId: 'test-owner',
    tenantId: challenge.tenantId,
    persistencePrincipal: executionOptions.persistencePrincipal
  });

  return { challenge, approval };
}

test('high-risk verification failure rolls back after a real approval and cannot be replayed', async t => {
  if (await skipIfOsSandboxUnavailable(t)) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-mission-8-rollback-'));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(
    path.join(root, 'test', 'failing.test.js'),
    "const test = require('node:test'); test('intentional failure', () => { throw new Error('intentional'); });\n"
  );

  const manifestPath = path.join(root, 'package.json');
  const original = '{"name":"mission-8-rollback"}\n';
  fs.writeFileSync(manifestPath, original);

  const runtime = createRuntime(root, { projectPolicy: { allowCommands: true, allowedCommands: ['node'] } });
  const { challenge, approval } = await approveChallenge(runtime);

  const persistencePrincipal = testExecutionOptions(runtime).persistencePrincipal;
  await assert.rejects(
    runtime.resume(challenge.executionId, { approval }, null, persistencePrincipal),
    error => error.code === 'PROJECT_EXECUTION_ROLLED_BACK' &&
      error.projectOutcome?.kind === 'rolled_back' && /^[a-f0-9]{64}$/.test(error.projectOutcome.receiptRef)
  );
  const execution = await runtime.persistence.executions.findById(challenge.executionId, { tenantId: challenge.tenantId, persistencePrincipal });
  assert.equal(execution.status, 'failed');
  const step = execution.steps.find(item => item.tool === 'project.execute_change');
  assert.equal(step.status, 'failed');
  assert.equal(step.result.status, 'failed');
  assert.equal(step.result.rollback.rolledBack, true);
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), original);

  const replay = await runtime.resume(challenge.executionId, { approval }, null, persistencePrincipal);
  assert.equal(replay.resumed, false);
  assert.equal(replay.reason, 'execution_already_terminal');
  assert.equal(replay.execution.status, 'failed');
  assert.deepEqual(replay.execution.metadata.projectOutcome, execution.metadata.projectOutcome);

  runtime.shutdown({ cancelQueued: false });
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(path.dirname(root), path.basename(root) + '.orient-agent-data'), { recursive: true, force: true });
});

test('high-risk crash after side effect does not execute the side effect twice', async t => {
  if (await skipIfOsSandboxUnavailable(t)) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-mission-8-crash-'));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(
    path.join(root, 'test', 'smoke.test.js'),
    "const test = require('node:test'); const assert = require('node:assert/strict'); test('smoke', () => assert.equal(1, 1));\n"
  );

  const manifestPath = path.join(root, 'package.json');
  fs.writeFileSync(manifestPath, '{"name":"mission-8-crash"}\n');

  const persistenceRoot = path.join(root, '.orient-state');
  const persistence = new JsonPersistence({ rootDir: persistenceRoot });
  let runtime = createRuntime(root, { persistence });
  const { challenge, approval } = await approveChallenge(runtime);

  const originalExecute = runtime.toolRegistry.execute.bind(runtime.toolRegistry);
  let executionCount = 0;
  runtime.toolRegistry.execute = async (name, input, context) => {
    if (name === 'project.execute_change') executionCount += 1;
    return originalExecute(name, input, context);
  };

  const originalCheckpoint = runtime.checkpoint.bind(runtime);
  let crashInjected = false;
  runtime.checkpoint = async (context, mode, reason, persistencePrincipal, approvalConsumption) => {
    if (!crashInjected && reason === 'step_completed:plan-1:step-2') {
      crashInjected = true;
      throw Object.assign(new Error('simulated process crash after side effect'), {
        code: 'SIMULATED_PROCESS_CRASH'
      });
    }
    return originalCheckpoint(context, mode, reason, persistencePrincipal, approvalConsumption);
  };

  // A real process death cannot run the normal recovery handler. Make the
  // injected crash escape that handler so the durable state remains at the
  // last committed checkpoint, exactly as it would after abrupt termination.
  runtime.executionRecoveryCoordinator.fail = async () => {
    throw Object.assign(new Error('simulated process terminated before recovery'), {
      code: 'SIMULATED_PROCESS_CRASH'
    });
  };

  await assert.rejects(
    runtime.resume(challenge.executionId, { approval }, null, testExecutionOptions(runtime).persistencePrincipal),
    error => error?.confirmation === 'STATUS_UNCONFIRMED' && error.recoveryRequired &&
      error.cause?.code === 'SIMULATED_PROCESS_CRASH'
  );

  assert.equal(crashInjected, true);
  assert.equal(executionCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).scripts.test, 'node --test');

  // Simulate a real process restart: discard the runtime, reopen every JSON
  // repository from disk, and resume without passing the original approval.
  runtime.shutdown({ cancelQueued: false });

  // Abrupt process death leaves its lease behind until TTL expiry. Advance the
  // persisted lease clock in the fixture instead of sleeping for 30 seconds.
  const checkpointPath = path.join(persistenceRoot, 'checkpoints.json');
  const checkpointRecords = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
  const persistedCheckpoint = checkpointRecords[challenge.executionId];
  assert.ok(persistedCheckpoint?.resumeLease, 'crash should leave the old resume lease durable');
  persistedCheckpoint.resumeLease.expiresAtMs = Date.now() - 1;
  persistedCheckpoint.resumeLease.expiresAt = new Date(Date.now() - 1).toISOString();
  fs.writeFileSync(checkpointPath, JSON.stringify(checkpointRecords, null, 2) + '\n');

  const restartedPersistence = new JsonPersistence({ rootDir: persistenceRoot });
  runtime = createRuntime(root, { persistence: restartedPersistence });

  const restartedExecute = runtime.toolRegistry.execute.bind(runtime.toolRegistry);
  runtime.toolRegistry.execute = async (name, input, context) => {
    if (name === 'project.execute_change') executionCount += 1;
    return restartedExecute(name, input, context);
  };

  const recovered = await runtime.resume(challenge.executionId, {}, null, testExecutionOptions(runtime).persistencePrincipal);
  assert.equal(recovered.resumed, true);
  assert.equal(recovered.execution.status, 'completed');
  assert.equal(executionCount, 1, 'restart must reuse the durable idempotency result, not repeat the side effect');
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).scripts.test, 'node --test');
  assert.ok(
    recovered.execution.events.some(event => event.type === 'idempotency.reused'),
    'recovery should record that it reused the completed idempotency record'
  );

  const terminal = await runtime.resume(challenge.executionId, {}, null, testExecutionOptions(runtime).persistencePrincipal);
  assert.equal(terminal.resumed, false);
  assert.equal(terminal.reason, 'execution_already_terminal');
  assert.equal(executionCount, 1);

  runtime.shutdown({ cancelQueued: false });
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(path.dirname(root), path.basename(root) + '.orient-agent-data'), { recursive: true, force: true });
});


test('concurrent resume attempts are serialized by the durable lease', async t => {
  if (await skipIfOsSandboxUnavailable(t)) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-mission-8-concurrent-resume-'));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(
    path.join(root, 'test', 'smoke.test.js'),
    "const test = require('node:test'); const assert = require('node:assert/strict'); test('smoke', () => assert.equal(1, 1));\n"
  );
  const manifestPath = path.join(root, 'package.json');
  fs.writeFileSync(manifestPath, '{"name":"mission-8-concurrent-resume"}\n');

  const persistence = new JsonPersistence({ rootDir: path.join(root, '.orient-state') });
  const runtimeA = createRuntime(root, { persistence });
  const { challenge, approval } = await approveChallenge(runtimeA);
  const runtimeB = createRuntime(root, { persistence });

  let signalEntered;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  let releaseRun;
  const runGate = new Promise(resolve => { releaseRun = resolve; });
  let sideEffectCount = 0;
  const originalExecute = runtimeA.toolRegistry.execute.bind(runtimeA.toolRegistry);
  runtimeA.toolRegistry.execute = async (name, input, context) => {
    if (name === 'project.execute_change') {
      signalEntered();
      await runGate;
      sideEffectCount += 1;
    }
    return originalExecute(name, input, context);
  };

  try {
    const firstResume = runtimeA.resume(challenge.executionId, { approval }, null, testExecutionOptions(runtimeA).persistencePrincipal);
    await entered;

    await assert.rejects(
      runtimeB.resume(challenge.executionId, { approval }, null, testExecutionOptions(runtimeB).persistencePrincipal),
      error => error?.code === 'CHECKPOINT_RESUME_LEASE_HELD'
    );
    assert.equal(sideEffectCount, 0, 'the blocked concurrent attempt must not reach tool execution');

    releaseRun();
    const firstResult = await firstResume;
    assert.equal(firstResult.resumed, true);
    assert.equal(firstResult.execution.status, 'completed');
    assert.equal(sideEffectCount, 1, 'only the lease owner may execute the approved side effect');

    const replay = await runtimeB.resume(challenge.executionId, { approval }, null, testExecutionOptions(runtimeB).persistencePrincipal);
    assert.equal(replay.resumed, false);
    assert.equal(replay.reason, 'execution_already_terminal');
    assert.equal(sideEffectCount, 1);
  } finally {
    releaseRun();
    runtimeA.shutdown({ cancelQueued: false });
    runtimeB.shutdown({ cancelQueued: false });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(path.dirname(root), path.basename(root) + '.orient-agent-data'), { recursive: true, force: true });
  }
});

// The decision and checkpoint are real. Substitute only the effect to
// exercise the request coordinator independently of OS command isolation.
for (const fault of ['none', 'step_completed', 'execution_completed', 'rollback_failed', 'rolled_back']) {
  test('approved project request confirms durable completion with fault=' + fault, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-project-confirm-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"confirm"}\n');
    const runtime = createRuntime(root);
    t.after(async () => {
      await runtime.shutdown({ cancelQueued: false });
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(root + '.orient-agent-data', { recursive: true, force: true });
    });
    const { challenge, approval } = await approveChallenge(runtime);
    const persistencePrincipal = testExecutionOptions(runtime).persistencePrincipal;
    const options = { persistencePrincipal, tenantId: challenge.tenantId };
    let calls = 0, injected = false;
    const original = runtime.toolRegistry.execute.bind(runtime.toolRegistry);
    runtime.toolRegistry.execute = async (name, input, context) => {
      if (name !== 'project.execute_change') return original(name, input, context);
      calls++;
      const receiptRef = require('node:crypto').createHash('sha256')
        .update(context.tenantId + '\0' + context.operationId).digest('hex');
      if (fault === 'rollback_failed') return {
        status: 'rollback-failed', rollback: { rolledBack: false }, projectOutcome: { kind: 'unknown' }
      };
      if (fault === 'rolled_back') return {
        status: 'failed', rollback: { rolledBack: true, restored: [] }, projectOutcome: { kind: 'rolled_back', receiptRef }
      };
      return { status: 'verified', verification: { status: 'passed', failed: 0 },
        projectOutcome: { kind: 'verified', receiptRef } };
    };
    const checkpoints = runtime.persistence.checkpoints;
    const save = checkpoints.save.bind(checkpoints);
    checkpoints.save = (snapshot, opts) => {
      if (!injected && opts.reason.split(':')[0] === fault) {
        injected = true;
        throw Error('injected save failure');
      }
      return save(snapshot, opts);
    };
    const id = challenge.executionId;
    const run = runtime.resume(id, { approval }, null, persistencePrincipal);
    if (fault === 'rollback_failed' || fault === 'rolled_back') {
      const uncertain = fault === 'rollback_failed';
      const code = uncertain ? 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' : 'PROJECT_EXECUTION_ROLLED_BACK';
      await assert.rejects(run, error => error.code === code);
      const record = runtime.persistence.executions.findById(id, options);
      const saved = checkpoints.findLatest(id, options);
      assert.equal(record.status, 'failed');
      assert.equal(saved.snapshot.status, 'failed');
      assert.equal(saved.snapshot.steps.at(-1).status, 'failed');
      assert.equal(saved.snapshot.steps.at(-1).result.rollback.rolledBack, !uncertain);
      assert.equal(record.metadata.projectOutcome.kind, uncertain ? 'unknown' : 'rolled_back');
      assert.equal(runtime.persistence.idempotency.findByKey(challenge.operationId, options).status,
        uncertain ? 'running' : 'completed');
      assert.equal((await runtime.resume(id, {}, null, persistencePrincipal)).resumed, false);
      assert.equal(calls, 1);
      return;
    }
    if (fault === 'none') {
      assert.equal((await run).execution.status, 'completed');
      assert.equal((await runtime.resume(id, {}, null, persistencePrincipal)).resumed, false);
    } else {
      await assert.rejects(run, error => error.confirmation === 'STATUS_UNCONFIRMED' && error.recoveryRequired);
      assert.equal(injected, true);
    }
    const record = runtime.persistence.executions.findById(id, options);
    const latest = checkpoints.findLatest(id, options);
    assert.equal(calls, 1);
    assert.equal(runtime.persistence.idempotency.findByKey(challenge.operationId, options).status, 'completed');
    assert.equal(record.status, fault === 'none' ? 'completed' : 'running');
    assert.equal(latest.snapshot.status, record.status);
    assert.equal(latest.snapshot.steps.at(-1).status, fault === 'step_completed' ? 'running' : 'completed');
  });
}
