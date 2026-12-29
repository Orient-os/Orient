'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const createPersistence = require('../../src/infrastructure/persistence/persistence-factory');
const OrientRuntime = require('../../src/core/runtime/orient-runtime');
const AgentOrchestrator = require('../../src/core/agent/orchestrator/agent-orchestrator');
const AgentRegistry = require('../../src/core/agent/boundary/agent-registry');
const { registerDefaultAgents } = require('../../src/core/agent/catalog/default-agents');
const PlannerService = require('../../src/application/planner/planner.service');
const PlanValidator = require('../../src/core/planning/validation/plan-validator');
const Replanner = require('../../src/core/planning/replanning/replanner');
const DecisionEngine = require('../../src/core/agent/decision/decision-engine');
const RecoveryEngine = require('../../src/core/agent/recovery/recovery-engine');
const CapabilityRegistry = require('../../src/core/agent/capability/capability-registry');
const CapabilityMapper = require('../../src/core/agent/capability/capability-mapper');
const defaultCapabilities = require('../../src/core/agent/capability/default-capabilities');
const defaultMappings = require('../../src/core/agent/capability/default-tool-capabilities');
const CapabilityPolicy = require('../../src/core/agent/policy/capability-policy');
const CapabilityGovernance = require('../../src/core/agent/capability/capability-governance');
const AuthorizationService = require('../../src/core/agent/authorization/authorization-service');
const ToolRegistry = require('../../src/core/tools/tool.registry');
const createProjectTools = require('../../src/application/tools/project.tools');
const AgentService = require('../../src/application/agent/agent.service');
const createAgentRoutes = require('../../src/interfaces/http/routes/agent.routes');
const { testExecutionOptions, testOwnerSession } = require('./execution-principal');

const tool = 'project.execute_change';
const tenantId = 'local';
const goal = 'Propose a project improvement and apply the proposed change';

// Only the mutation is a probe. A durable append counts every dispatch across processes.
function counter(root) {
  return async (input, context) => {
    assert.equal(input.proposals.length, 1);
    assert.equal(context.tenantId, tenantId);
    assert.match(context.operationId, /^[a-f0-9]{64}$/);
    fs.appendFileSync(path.join(root, 'effects'), context.operationId + '\n', { flush: true });
    const receiptRef = createHash('sha256').update(tenantId + '\0' + context.operationId).digest('hex');
    if (fs.existsSync(path.join(root, 'rollback-probe'))) {
      return { status: 'failed', rollback: { rolledBack: true, restored: [] },
        projectOutcome: { kind: 'rolled_back', receiptRef } };
    }
    return { status: 'verified', verification: { status: 'passed', failed: 0 },
      projectOutcome: { kind: 'verified', receiptRef } };
  };
}

function effects(root) {
  const file = path.join(root, 'effects');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
}

async function open(root, mode) {
  const enabledPersistenceCapabilities = ['approval.durable', 'execution.atomicCommit', 'execution.resumeLease'];
  const service = createPersistence({ persistenceMode: mode, agentDataDirectory: path.join(root, 'state'),
    enabledPersistenceCapabilities });
  let runtime;
  try {
    await service.initialize?.();
    const verified = await service.verify();
    assert.equal(verified.interfacesVerified, true);
    const db = service.adapter;
    assert.equal(db.health().adapter, mode);
    const agentRegistry = registerDefaultAgents(new AgentRegistry());
    const capabilityRegistry = defaultCapabilities(new CapabilityRegistry());
    const capabilityMapper = defaultMappings(new CapabilityMapper());
    const tools = new ToolRegistry();
    for (const definition of createProjectTools({ projectRoot: path.join(root, 'project') })) {
      tools.register(definition.name === tool ? { ...definition, execute: counter(root) } : definition);
    }
    tools.seal();
    const { ownerAuth, cookie, csrfToken } = await testOwnerSession();
    const sessionId = ownerAuth.authenticate(cookie.split('=')[1]).sessionId;
    runtime = new OrientRuntime({
      projectReviewStore: require('../../src/infrastructure/persistence/project-review-v2'),
      toolRegistry: tools, agentRegistry, tenantId, userId: 'owner',
      persistence: db, persistenceCapabilities: verified,
      agentOrchestrator: new AgentOrchestrator({
        planner: new PlannerService({ toolRegistry: tools }),
        planValidator: new PlanValidator({ maxSteps: 5, toolRegistry: tools }),
        replanner: new Replanner(), decisionEngine: new DecisionEngine(), recoveryEngine: new RecoveryEngine()
      }),
      capabilityGovernance: new CapabilityGovernance({ capabilityMapper, capabilityRegistry, agentRegistry }),
      authorizationService: new AuthorizationService({ capabilityMapper,
        capabilityPolicy: new CapabilityPolicy({ capabilityRegistry }) }),
      approvalDecisionAuthorizer: ({ actorId }) => ownerAuth.isActiveSession(actorId),
      ownerSessionAuthorizer: id => ownerAuth.isActiveSession(id)
    });
    const options = testExecutionOptions(runtime, { ownerSessionContext: { sessionId } });
    const scope = { tenantId, persistencePrincipal: options.persistencePrincipal };
    const routes = createAgentRoutes(new AgentService(runtime));
    const server = require('../../src/interfaces/http/server')({ memoryRoutes: {}, agentRoutes: routes, ownerAuth });
    async function resume({ executionId, approvalId }) {
      if (!server.listening) {
        server.listen(0, '127.0.0.1');
        await require('node:events').once(server, 'listening');
      }
      const origin = 'http://127.0.0.1:' + server.address().port;
      const reply = await fetch(origin + '/owner/executions/' + executionId + '/resume', {
        method: 'POST', body: JSON.stringify({ approval: { approvalId } }),
        headers: { cookie, origin, 'x-orient-csrf': csrfToken, 'content-type': 'application/json' }
      });
      return { ...await reply.json(), status: reply.status };
    }
    async function approve() {
      let challenge;
      await assert.rejects(runtime.execute(goal, options), error => {
        if (error.code !== 'APPROVAL_REQUIRED') throw error;
        challenge = error.executionContext;
        return true;
      });
      const { approvalId, executionId, operationId } = challenge;
      assert.equal(challenge.tool, tool);
      assert.ok(approvalId && executionId && operationId);
      assert.deepEqual(effects(root), []);
      assert.equal(await db.idempotency.findByKey(operationId, scope), null);
      await runtime.decideApproval({ ...scope, approvalId, executionId, actorId: sessionId, decision: 'approved' });
      const approval = await db.approvals.findById(approvalId, scope);
      assert.equal(approval.decision.status, 'approved');
      assert.equal(approval.metadata.operationId, operationId);
      return { executionId, approvalId, operationId };
    }
    return { db, runtime, scope, approve, resume, async close() {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      try { await runtime.shutdown(); } finally { await service.close(); }
    } };
  } catch (error) {
    await service.close();
    throw error;
  }
}

// Stop in the real agent loop after the verified tool return, before the first
// terminal storage write. No reservation or checkpoint is synthesized.
async function cut(root, mode, serializedRequest) {
  const request = JSON.parse(serializedRequest);
  const worker = await open(root, mode);
  const repo = worker.db.idempotency;
  const complete = repo.complete.bind(repo);
  repo.complete = function (key, result, ...rest) {
    if (key !== request.operationId) return complete(key, result, ...rest);
    assert.equal(result.projectOutcome.kind, 'verified');
    assert.deepEqual(effects(root), [key]);
    fs.writeFileSync(path.join(root, 'cut'), key, { flush: true, flag: 'wx' });
    process.kill(process.pid, 'SIGKILL');
    assert.fail('worker survived SIGKILL');
  };
  // Use the real lease clock and wait out this short lease in the parent.
  worker.runtime.requestExecutionCoordinator.resumeLeaseDurationMs = 2000;
  try {
    await worker.resume(request);
    assert.fail('did not reach the reservation completion boundary');
  } finally {
    await worker.close();
  }
}

if (require.main === module && process.argv[2] === 'cut') {
  cut(process.argv[3], process.argv[4], process.argv[5]).catch(() => {
    console.error('Cut worker failed.');
    process.exitCode = 2;
  });
}

module.exports = { open, effects, tool };
