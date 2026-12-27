'use strict';

const test = require('node:test');
const { testExecutionOptions } = require('../helpers/execution-principal');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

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
const ProjectOperationReceiptStore = require('../../src/infrastructure/execution/project-operation-receipt-store');
const CapabilityMapper = require('../../src/core/agent/capability/capability-mapper');
const PolicyEngine = require('../../src/core/agent/policy/policy-engine');
const AuthorizationService = require('../../src/core/agent/authorization/authorization-service');
const JsonPersistence = require('../../src/infrastructure/persistence/json-persistence');
const verifiedJsonPersistenceCapabilities = require('../helpers/json-persistence-capabilities');
const AgentService = require('../../src/application/agent/agent.service');
const ApprovalService = require('../../src/core/agent/approval/approval-service');
const OwnerAuthService = require('../../src/core/security/owner-auth-service');
const createAgentRoutes = require('../../src/interfaces/http/routes/agent.routes');
const createServer = require('../../src/interfaces/http/server');
const WorkspacePolicy = require('../../src/core/agent/project-builder/workspace/workspace-policy');
const CommandRunner = require('../../src/core/agent/project-builder/workspace/command-runner');

const TENANT = 'tenant-http-approval-restart';
const PASSWORD = 'owner-approval-restart-test-secret-2026';

async function sandboxAvailable(root) {
  const policy = new WorkspacePolicy({
    allowedRoot: root,
    allowCommands: true,
    allowedCommands: ['node'],
    timeoutMs: 5000
  });
  const result = await new CommandRunner({ policy }).run('node', { args: ['--version'] });
  return !(result.code !== 0 && /Failed RTM_NEWADDR|Operation not permitted/.test(result.stderr || ''));
}

function createRuntime(root, persistence, ownerAuth, recordFixtureExecution = null) {
  const agentDataRoot = path.join(path.dirname(root), path.basename(root) + '.orient-agent-data');
  fs.mkdirSync(agentDataRoot, { recursive: true, mode: 0o700 });
  const operationReceiptStore = new ProjectOperationReceiptStore({
    directory: path.join(agentDataRoot, 'project-operation-receipts')
  });
  const registry = new AgentRegistry();
  registerDefaultAgents(registry);
  const tools = new ToolRegistry();
  for (const tool of createProjectTools({
    projectRoot: root,
    policy: { allowCommands: true, allowedCommands: ['node'] },
    operationReceiptStore
  })) {
    if (recordFixtureExecution && tool.name === 'project.execute_change') {
      // Keep the real Runtime approval gate and replace only the final side
      // effect with a probe; this case does not need an OS command sandbox.
      tools.register({ ...tool, sandbox: null, execute: recordFixtureExecution });
    } else {
      tools.register(tool);
    }
  }

  const orchestrator = new AgentOrchestrator({
    planner: new PlannerService(),
    planValidator: new PlanValidator({ maxSteps: 5, toolRegistry: tools }),
    replanner: new Replanner({ maxReplans: 1 }),
    decisionEngine: new DecisionEngine(),
    recoveryEngine: new RecoveryEngine()
  });
  const approvals = new ApprovalService({
    repository: persistence.approvals,
    tenantId: TENANT
  });
  const authorization = new AuthorizationService({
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
    toolRegistry: tools,
    agentOrchestrator: orchestrator,
    authorizationService: authorization,
    approvalService: approvals,
    persistence,
    persistenceCapabilities: verifiedJsonPersistenceCapabilities(persistence),
    tenantId: TENANT,
    userId: 'owner',
    agentRegistry: registry,
    approvalDecisionAuthorizer: ({ actorId }) => ownerAuth?.isActiveSession(actorId) === true,
    ownerSessionAuthorizer: sessionId => ownerAuth?.isActiveSession(sessionId) === true  });
}

async function startServer(runtime, ownerAuth) {
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: createAgentRoutes(new AgentService(runtime)),
    tenantId: TENANT,
    ownerAuth
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

async function stopServer(server) {
  if (server?.listening) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function checkOwnerResume(t, { freshOwnerSession, realSandbox = !freshOwnerSession, rollbackEvidence = false, rollbackFailureEvidence = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-http-approval-restart-'));
  const agentDataRoot = path.join(path.dirname(root), path.basename(root) + '.orient-agent-data');
  let runtime;
  let server;
  let executions = 0;
  const probe = !realSandbox ? async (_input, context) => {
    executions += 1;
    // Controlled success probe only; real sandbox cases still require a durable receipt.
    return { changed: true, status: 'verified', verification: { status: 'passed', failed: 0 },
      projectOutcome: { kind: 'verified', receiptRef: require('node:crypto').createHash('sha256')
        .update(context.tenantId + '\0' + context.operationId).digest('hex') } };
  } : null;
  const packagePath = path.join(root, 'package.json');
  const originalPackage = '{"name":"http-approval-restart"}\n';
  const receiptsPath = path.join(agentDataRoot, 'project-operation-receipts');
  const receiptFiles = () => {
    try {
      return fs.readdirSync(receiptsPath).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const assertNoEffect = message => {
    if (realSandbox) {
      assert.equal(fs.readFileSync(packagePath, 'utf8'), originalPackage, message);
      assert.deepEqual(receiptFiles(), [], message);
    } else {
      assert.equal(executions, 0, message);
    }
  };
  try {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    fs.writeFileSync(path.join(root, 'AGENT.md'), '# HTTP approval restart fixture\n');
    fs.writeFileSync(path.join(root, 'test', 'smoke.test.js'),
      rollbackEvidence || rollbackFailureEvidence
        ? "const test = require('node:test'); const assert = require('node:assert/strict'); test('smoke', () => assert.equal(1, 2));\n"
        : "const test = require('node:test'); const assert = require('node:assert/strict'); test('smoke', () => assert.equal(1, 1));\n");
    fs.writeFileSync(packagePath, originalPackage);

    if (!freshOwnerSession && !await sandboxAvailable(root)) {
      t.skip('host cannot create the OS sandbox network namespace; high-risk execution must fail closed');
      return;
    }

    const persistenceRoot = path.join(root, '.orient-state');
    let persistence = new JsonPersistence({ rootDir: persistenceRoot });
    let ownerAuth = new OwnerAuthService({ password: PASSWORD });
    runtime = createRuntime(root, persistence, ownerAuth, probe);
    ({ server } = await startServer(runtime, ownerAuth));
    let origin = 'http://127.0.0.1:' + server.address().port;

    const login = await fetch(origin + '/owner/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const loginBody = await login.json();
    assert.equal(typeof loginBody.csrfToken, 'string');

    const ownerSessionContext = { sessionId: ownerAuth.authenticate(cookie.split('=')[1]).sessionId };
    const executionOptions = testExecutionOptions(runtime, { ownerSessionContext });
    const { persistencePrincipal } = executionOptions;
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
    assert.ok(challenge.approvalId, 'runtime must persist the approval challenge before returning');

    const csrfRejected = await fetch(origin + '/owner/approvals/' + encodeURIComponent(challenge.approvalId) + '/decision', {
      method: 'POST',
      headers: {
        cookie: login.headers.get('set-cookie').split(';')[0],
        origin,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        executionId: challenge.executionId,
        decision: 'approved'
      })
    });
    assert.equal(csrfRejected.status, 403, 'approval decisions must reject missing CSRF proof');
    assert.equal((await csrfRejected.json()).code, 'OWNER_CSRF_REJECTED');

    const decision = await fetch(origin + '/owner/approvals/' + encodeURIComponent(challenge.approvalId) + '/decision', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: origin,
        Cookie: cookie,
        'x-orient-csrf': loginBody.csrfToken
      },
      body: JSON.stringify({
        executionId: challenge.executionId,
        decision: 'approved',
        actorId: 'public:forged-actor'
      })
    });
    assert.equal(decision.status, 200, await decision.text());

    const storedDecision = await runtime.approvalService.getApprovedForExecution({
      approvalId: challenge.approvalId,
      executionId: challenge.executionId,
      tenantId: TENANT,
      persistencePrincipal
    });
    assert.equal(storedDecision.decision.actorId, ownerSessionContext.sessionId);

    // Reopen all durable state. The fresh-session variant also reconstructs the
    // in-memory authentication service, which a real process restart would do.
    await stopServer(server);
    server = null;
    await runtime.shutdown({ cancelQueued: false });
    runtime = null;
    persistence = new JsonPersistence({ rootDir: persistenceRoot });
    if (freshOwnerSession) ownerAuth = new OwnerAuthService({ password: PASSWORD });
    runtime = createRuntime(root, persistence, ownerAuth, probe);
    ({ server, origin } = await startServer(runtime, ownerAuth));

    let resumeCookie = cookie;
    let resumeCsrf = loginBody.csrfToken;
    if (freshOwnerSession) {
      assert.equal(ownerAuth.authenticate(cookie.split('=')[1]), null);
      const checkpointBeforeLogin = await persistence.checkpoints.findLatest(challenge.executionId, {
        tenantId: TENANT, persistencePrincipal
      });
      assert.ok(checkpointBeforeLogin, 'restart must retain the checkpoint while waiting for the owner');
      const blocked = await fetch(origin + '/owner/executions/' + encodeURIComponent(challenge.executionId) + '/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: origin },
        body: JSON.stringify({ approval: { approvalId: challenge.approvalId } })
      });
      assert.equal(blocked.status, 401);
      assert.equal((await blocked.json()).code, 'OWNER_AUTH_REQUIRED');
      assertNoEffect('starting a new runtime must not execute approved work');

      const freshLogin = await fetch(origin + '/owner/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: origin },
        body: JSON.stringify({ password: PASSWORD })
      });
      assert.equal(freshLogin.status, 200);
      resumeCookie = freshLogin.headers.get('set-cookie').split(';')[0];
      resumeCsrf = (await freshLogin.json()).csrfToken;
      assert.notEqual(ownerAuth.authenticate(resumeCookie.split('=')[1]).sessionId, ownerSessionContext.sessionId);
      assertNoEffect('signing in alone must not start the operation');

      const decisionPath = '/owner/approvals/' + encodeURIComponent(challenge.approvalId) + '/decision';
      const conflict = await fetch(origin + decisionPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', Origin: origin,
          Cookie: resumeCookie, 'x-orient-csrf': resumeCsrf
        },
        body: JSON.stringify({ executionId: challenge.executionId, decision: 'approved' })
      });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).code, 'APPROVAL_DECISION_CONFLICT');
      const readDecision = executionId => origin + decisionPath + '?executionId=' + encodeURIComponent(executionId);
      const unauthenticatedLookup = await fetch(readDecision(challenge.executionId));
      assert.equal(unauthenticatedLookup.status, 401);
      await unauthenticatedLookup.arrayBuffer();
      const mismatchedLookup = await fetch(readDecision('different-execution'), { headers: { Cookie: resumeCookie } });
      assert.equal(mismatchedLookup.status, 404);
      await mismatchedLookup.arrayBuffer();
      const recorded = await fetch(readDecision(challenge.executionId), { headers: { Cookie: resumeCookie } });
      assert.equal(recorded.status, 200);
      assert.deepEqual(await recorded.json(), { decision: 'approved' });
      assertNoEffect('looking up a previously approved decision must not start execution');
    }

    const resume = await fetch(origin + '/owner/executions/' + encodeURIComponent(challenge.executionId) + '/resume', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: origin,
        Cookie: resumeCookie,
        'x-orient-csrf': resumeCsrf
      },
      body: JSON.stringify({ approval: { approvalId: challenge.approvalId } })
    });
    const resumeBody = await resume.text();
    const resumed = JSON.parse(resumeBody);
    if (rollbackFailureEvidence) {
      assert.equal(resume.status, 409, resumeBody);
      assert.equal(resumed.code, 'PROJECT_EXECUTION_OUTCOME_UNKNOWN');
      assert.equal(resumed.retryable, false);
      assert.deepEqual(resumed.task.projectOutcome, { kind: 'unknown' });
      const record = await persistence.executions.findById(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      const step = record.steps.find(entry => entry.tool === 'project.execute_change');
      assert.equal(record.status, 'failed');
      const checkpoint = await persistence.checkpoints.findLatest(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      assert.ok(checkpoint, 'terminal checkpoint must exist');
      assert.equal(checkpoint.snapshot.executionId, record.executionId);
      assert.equal(checkpoint.snapshot.goalId, record.goalId);
      assert.equal(checkpoint.snapshot.status, 'failed');
      assert.equal(checkpoint.snapshot.goal.status, 'failed');
      assert.equal(step.status, 'failed');
      assert.equal(step.result.status, 'rollback-failed');
      assert.equal(step.result.rollback.rolledBack, false);
      assert.deepEqual(step.result.projectOutcome, { kind: 'unknown' });
      assert.ok(record.observations.filter(o => o.tool === 'project.execute_change').every(o => o.success === false));
      assert.deepEqual(receiptFiles(), []);
      const intentNames = fs.readdirSync(receiptsPath).filter(name => /^[a-f0-9]{64}\.json\.intent\.json$/.test(name));
      assert.equal(intentNames.length, 1);
      const intentPath = path.join(receiptsPath, intentNames[0]);
      const intentBytes = fs.readFileSync(intentPath);
      const intent = JSON.parse(intentBytes);
      const lockPath = path.join(receiptsPath, 'workspace-locks', intent.workspaceId + '.lock');
      assert.ok(fs.existsSync(lockPath), 'unproven rollback retains workspace lock');
      const current = fs.readFileSync(packagePath, 'utf8');
      assert.notEqual(current, originalPackage, 'fixture intentionally prevents rollback; do not claim restoration');
      const replay = await fetch(origin + '/owner/executions/' + encodeURIComponent(challenge.executionId) + '/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: origin, Cookie: resumeCookie, 'x-orient-csrf': resumeCsrf },
        body: JSON.stringify({ approval: { approvalId: challenge.approvalId } })
      });
      assert.equal(replay.status, 200);
      const replayed = await replay.json();
      assert.equal(replayed.resumed, false);
      assert.equal(replayed.reason, 'execution_already_terminal');
      assert.equal(replayed.reconciled, false);
      assert.deepEqual(await persistence.checkpoints.findLatest(challenge.executionId, { tenantId: TENANT, persistencePrincipal }), checkpoint,
        'terminal replay must not overwrite the full checkpoint with a summary');
      assert.deepEqual(replayed.execution.projectOutcome, { kind: 'unknown' });
      assert.deepEqual(receiptFiles(), []);
      assert.deepEqual(fs.readFileSync(intentPath), intentBytes);
      assert.equal(fs.readFileSync(packagePath, 'utf8'), current);
      assert.ok(fs.existsSync(lockPath));
      console.log('UNKNOWN_FIXTURE_EVIDENCE ' + JSON.stringify({
        http: resume.status, persistedStatus: record.status, innerStatus: step.result.status,
        rollback: step.result.rollback.rolledBack, committedReceiptCount: 0,
        pendingIntentCount: 1, lockRetained: true, replayed: false, fixtureBytesUnchangedAfterReplay: true
      }));
      return;
    }
    if (rollbackEvidence) {
      assert.equal(resume.status, 409, resumeBody);
      assert.equal(resumed.ok, false);
      assert.equal(resumed.code, 'PROJECT_EXECUTION_ROLLED_BACK');
      assert.equal(resumed.retryable, false);
      assert.equal(resumed.task.id, challenge.executionId);
      assert.deepEqual(Object.keys(resumed).sort(), ['code', 'message', 'ok', 'retryable', 'task']);
      assert.equal(resumed.message, 'Project verification failed and changes were rolled back.');
      assert.equal(resumeBody.includes(root), false);
      assert.equal(resumeBody.includes('package.json'), false);
      const record = await persistence.executions.findById(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      const step = record.steps.find(entry => entry.tool === 'project.execute_change');
      assert.ok(step, 'real project mutation result must be persisted');
      const inner = step.result;
      const receipts = receiptFiles();
      assert.equal(receipts.length, 1);
      const receiptPath = path.join(receiptsPath, receipts[0]);
      const receiptBytes = fs.readFileSync(receiptPath);
      const receipt = JSON.parse(receiptBytes);
      const lockPath = path.join(receiptsPath, 'workspace-locks', receipt.workspaceId + '.lock');
      const actualPackage = fs.readFileSync(packagePath, 'utf8');
      const events = await persistence.events.findByExecutionId(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      const eventTypes = events.map(event => event.type);
      const check = inner.verification?.checks?.find(entry => entry.id === 'node-test-suite');
      const evidence = {
        http: resume.status, outerStatus: resumed.task.status,
        persistedExecutionStatus: record.status, stepStatus: step.status,
        observations: (record.observations || []).filter(o => o.tool === 'project.execute_change').map(o => ({ success: o.success })),
        innerStatus: inner.status, verificationStatus: inner.verification?.status, failedChecks: inner.verification?.failed,
        commandCheck: check, rollback: inner.rollback,
        receiptOutcome: receipt.outcome, receiptResultStatus: receipt.result?.status,
        receiptSha256: require('node:crypto').createHash('sha256').update(receiptBytes).digest('hex'),
        receiptVerification: receipt.result?.verification?.status, receiptRollback: receipt.result?.rollback,
        originalPackage, actualPackage, lockPresent: fs.existsSync(lockPath), eventCount: eventTypes.length, events: eventTypes
      };
      console.log('ROLLBACK_EVIDENCE ' + JSON.stringify(evidence));
      assert.equal(inner.status, 'failed');
      assert.equal(inner.verification.status, 'failed');
      assert.equal(check.passed, false);
      assert.ok((typeof check.error === 'string' && check.error.length > 0) ||
        (Number.isInteger(check.result?.exitCode) && check.result.exitCode !== 0),
        'actual command verification refusal or failure evidence is required');
      assert.equal(inner.rollback.rolledBack, true);
      assert.equal(actualPackage, originalPackage);
      assert.equal(receipt.outcome, 'rolled_back');
      assert.equal(receipt.result.status, 'failed');
      assert.equal(fs.existsSync(lockPath), false, 'proven rollback releases lock');
      const checkpointBeforeReplay = await persistence.checkpoints.findLatest(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      assert.ok(checkpointBeforeReplay, 'terminal checkpoint must exist before replay');
      assert.equal(checkpointBeforeReplay.snapshot.status, 'failed');
      assert.equal(checkpointBeforeReplay.snapshot.goal.status, 'failed');
      const replay = await fetch(origin + '/owner/executions/' + encodeURIComponent(challenge.executionId) + '/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: origin, Cookie: resumeCookie, 'x-orient-csrf': resumeCsrf },
        body: JSON.stringify({ approval: { approvalId: challenge.approvalId } })
      });
      const replayed = await replay.json();
      console.log('ROLLBACK_REPLAY ' + JSON.stringify({ http: replay.status, resumed: replayed.resumed, reason: replayed.reason,
        receiptBytesUnchanged: receiptBytes.equals(fs.readFileSync(receiptPath)),
        packageBytesUnchanged: fs.readFileSync(packagePath, 'utf8') === originalPackage,
        lockPresent: fs.existsSync(lockPath) }));
      assert.equal(replay.status, 200);
      assert.equal(replayed.resumed, false);
      assert.equal(replayed.reason, 'execution_already_terminal');
      assert.equal(replayed.reconciled, false);
      assert.deepEqual(receiptFiles(), receipts);
      assert.deepEqual(fs.readFileSync(receiptPath), receiptBytes);
      assert.equal(fs.readFileSync(packagePath, 'utf8'), originalPackage);
      assert.equal(fs.existsSync(lockPath), false);
      assert.equal(resumed.task.status, 'failed', 'rolled-back project mutation is not completed work');
      assert.equal(record.status, 'failed');
      const checkpoint = await persistence.checkpoints.findLatest(challenge.executionId, { tenantId: TENANT, persistencePrincipal });
      assert.ok(checkpoint, 'terminal checkpoint must exist');
      assert.equal(checkpoint.snapshot.executionId, record.executionId);
      assert.equal(checkpoint.snapshot.goalId, record.goalId);
      assert.equal(checkpoint.snapshot.status, 'failed');
      assert.equal(checkpoint.snapshot.goal.status, 'failed');
      assert.deepEqual(checkpoint, checkpointBeforeReplay, 'terminal replay must not overwrite the full checkpoint with a summary');
      assert.equal(step.status, 'failed');
      assert.deepEqual(resumed.task.projectOutcome, { kind: 'rolled_back', receiptRef: receipts[0].slice(0, -5) });
      assert.deepEqual(replayed.execution.projectOutcome, resumed.task.projectOutcome);
      assert.equal(replayed.execution.status, 'failed');
      assert.deepEqual(record.metadata.projectOutcome, resumed.task.projectOutcome);
      assert.ok(record.observations.filter(o => o.tool === 'project.execute_change').every(o => o.success === false));
      assert.ok(events.some(event => event.type === 'execution.step.failed' && event.data?.tool === 'project.execute_change'));
      assert.ok(!events.some(event => event.type === 'execution.step.completed' && event.data?.tool === 'project.execute_change'));
      assert.ok(eventTypes.includes('goal.failed') && eventTypes.includes('execution.failed'));
      assert.ok(!eventTypes.includes('goal.completed') && !eventTypes.includes('execution.completed'));
      return;
    }
    assert.equal(resume.status, 200, resumeBody);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.execution.status, 'completed');
    if (!realSandbox) assert.equal(executions, 1);
    else assert.equal(JSON.parse(fs.readFileSync(packagePath, 'utf8')).scripts.test, 'node --test');
    const sandboxReceipts = freshOwnerSession && realSandbox ? receiptFiles() : null;
    if (sandboxReceipts) assert.equal(sandboxReceipts.length, 1, 'the verified workspace write must produce one receipt');

    const persisted = await persistence.approvals.findById(challenge.approvalId, { tenantId: TENANT, persistencePrincipal });
    assert.ok(persisted, 'approval record must remain durable after the resume consumes it');
    assert.equal(persisted.decision.status, 'approved');
    assert.equal(persisted.decision.actorId, ownerSessionContext.sessionId);
    if (sandboxReceipts) assert.equal(persisted.used, true);

    const replay = await fetch(origin + '/owner/executions/' + encodeURIComponent(challenge.executionId) + '/resume', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: origin,
        Cookie: resumeCookie,
        'x-orient-csrf': resumeCsrf
      },
      body: JSON.stringify({ approval: { approvalId: challenge.approvalId } })
    });
    assert.equal(replay.status, 200);
    const replayed = await replay.json();
    assert.equal(replayed.resumed, false);
    assert.equal(replayed.reason, 'execution_already_terminal');
    if (!realSandbox) assert.equal(executions, 1, 'repeating resume must not re-execute the operation');
    if (sandboxReceipts) {
      assert.deepEqual(receiptFiles(), sandboxReceipts, 'repeating resume must not create another operation receipt');
      assert.equal(JSON.parse(fs.readFileSync(packagePath, 'utf8')).scripts.test, 'node --test');
    }
  } finally {
    await stopServer(server);
    if (runtime) await runtime.shutdown({ cancelQueued: false });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(agentDataRoot, { recursive: true, force: true });
  }
}

test('owner HTTP decision resumes the same high-risk mission after runtime restart using durable approval', async t => {
  await checkOwnerResume(t, { freshOwnerSession: false });
});

test('durable approval waits for a fresh owner sign-in and explicit resume after restart', async t => {
  await checkOwnerResume(t, { freshOwnerSession: true });
});

test('a fresh owner session explicitly resumes one verified workspace write after restart', async t => {
  await checkOwnerResume(t, { freshOwnerSession: true, realSandbox: true });
});

test('rolled-back project verification failure is not reported as completed work', async t => {
  await checkOwnerResume(t, { freshOwnerSession: true, realSandbox: true, rollbackEvidence: true });
});

test('injected rollback failure remains unknown with intent and lock retained, without replay', async t => {
  // Fault injection only: production ProjectModifier normally has a rollback implementation.
  const ProjectModifier = require('../../src/core/agent/project-builder/modification/project-modifier');
  const original = ProjectModifier.prototype.rollback;
  let injected = 0;
  ProjectModifier.prototype.rollback = async function () {
    injected += 1;
    throw Object.assign(new Error('synthetic rollback fault'), { code: 'WORKSPACE_ROLLBACK_CONFLICT' });
  };
  try {
    await checkOwnerResume(t, { freshOwnerSession: true, realSandbox: true, rollbackFailureEvidence: true });
    assert.equal(injected, 1);
  } finally {
    ProjectModifier.prototype.rollback = original;
  }
});
