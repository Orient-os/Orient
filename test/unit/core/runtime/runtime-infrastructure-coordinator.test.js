const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');

const RuntimeInfrastructureCoordinator =
  require('../../../../src/core/runtime/runtime-infrastructure-coordinator');

test('builds local workflow infrastructure with canonical tenant quota policy', () => {
  const scheduler = {
    async: false,
    shutdown: () => 'stopped'
  };

  const coordinator = new RuntimeInfrastructureCoordinator({
    workflowScheduler: scheduler,
    tenantId: 'tenant-a',
    maxConcurrent: 2,
    maxQueueDepth: 7,
    maxRetries: 3,
    maxInputChars: 123,
    maxToolInputChars: 456
  });

  assert.equal(coordinator.workflowScheduler, scheduler);
  assert.equal(coordinator.tenantQuotaPolicy.maxConcurrent, 2);
  assert.equal(coordinator.tenantQuotaPolicy.maxQueued, 7);
  assert.equal(coordinator.tenantQuotaPolicy.maxRetries, 3);
  assert.equal(coordinator.tenantQuotaService.scheduler, scheduler);
  assert.equal(coordinator.shutdown(), 'stopped');
});

test('reuses supplied quota policy and quota service', () => {
  const scheduler = { async: true, shutdown: () => null };
  const quotaPolicy = {
    maxConcurrent: 4,
    maxQueued: 9,
    toJSON: () => ({ maxConcurrent: 4 })
  };
  const quotaService = { scheduler: null };

  const coordinator = new RuntimeInfrastructureCoordinator({
    workflowScheduler: scheduler,
    tenantId: 'tenant-b',
    quotaPolicy,
    quotaService
  });

  assert.equal(coordinator.tenantQuotaPolicy, quotaPolicy);
  assert.equal(coordinator.tenantQuotaService, quotaService);
  assert.equal(coordinator.tenantQuotaService.scheduler, scheduler);
  assert.equal(scheduler.quotaPolicy, quotaPolicy);
});


test('runtime wires optional agent governance services into the execution loop', () => {
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const agentInvocationService = { authorize() { return { invocationId: 'test' }; } };
  const capabilityGovernance = { authorizeTool() { return { agentId: 'test', tool: 'test', capability: 'test', risk: 'low' }; } };

  const runtime = new OrientRuntime({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: {
      async plan() {
        return { plan: { steps: [] }, validation: { valid: true, steps: [] } };
      }
    },
    agentInvocationService,
    capabilityGovernance
  });

  assert.equal(runtime.agentLoop.agentInvocationService, agentInvocationService);
  assert.equal(runtime.agentLoop.capabilityGovernance, capabilityGovernance);
  runtime.shutdown({ cancelQueued: false });
});


test('PostgreSQL workflow recovery waits for a trusted worker principal', async () => {
  let recoveryCalls = 0;
  const persistence = {
    isAsync: true,
    db: {},
    workflows: {
      async findAll() { recoveryCalls += 1; return []; },
      async claimQueued() { recoveryCalls += 1; return []; }
    },
    workflowLeases: {},
    tenantQuotas: { async ensureTenant() {} }
  };
  const coordinator = new RuntimeInfrastructureCoordinator({
    persistence,
    tenantId: 'tenant-worker'
  });
  await coordinator.recoveryReady;
  assert.equal(recoveryCalls, 0);
  await coordinator.shutdown();
});


test('runtime composes durable mission recovery into the async workflow scheduler', () => {
  const persistence = {
    isAsync: true,
    db: {},
    events: {
      async findByAggregateId() { return []; },
      async appendMissionEvent() { return null; }
    },
    workflows: {
      async findAll() { return []; },
      async findById() { return null; },
      async repair() { return null; },
      async claimQueued() { return []; },
      async save() {}
    },
    workflowLeases: {},
    tenantQuotas: { async ensureTenant() {} }
  };
  const coordinator = new RuntimeInfrastructureCoordinator({
    persistence,
    tenantId: 'tenant-durable-recovery'
  });
  assert.ok(coordinator.missionEventRecovery);
  assert.equal(coordinator.workflowScheduler.missionEventRecovery, coordinator.missionEventRecovery);
  assert.equal(coordinator.workflowScheduler.missionEventSink, coordinator.missionEventSink);
  coordinator.shutdown();
});


test('deferred runtime infrastructure performs quota initialization only after explicit start', async () => {
  let initialized = 0;
  const persistence = {
    isAsync: true,
    db: {},
    workflows: {
      async findAll() { return []; },
      async claimQueued() { return []; }
    },
    workflowLeases: {},
    tenantQuotas: {
      async ensureTenant() { initialized += 1; }
    }
  };

  const coordinator = new RuntimeInfrastructureCoordinator({
    persistence,
    tenantId: 'tenant-deferred',
    deferStartup: true
  });

  assert.equal(initialized, 0);
  assert.equal(coordinator.started, false);
  await coordinator.start();
  assert.equal(initialized, 1);
  assert.equal(coordinator.started, true);
  await coordinator.start();
  assert.equal(initialized, 1);
  await coordinator.shutdown();
});


test('runtime rejects workflow execution when neither durable nor explicitly degraded workflow capability is enabled', async () => {
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const runtime = new OrientRuntime({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: {
      async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; }
    },
    persistenceCapabilities: {
      adapter: 'json',
      profile: 'local',
      capabilities: {
        'workflow.durable': { enabled: false, status: 'UNSUPPORTED' },
        'workflow.ephemeral': { enabled: false, status: 'DEGRADED' }
      }
    }
  });

  await assert.rejects(
    runtime.executeWorkflow({ workflowId: 'blocked-workflow' }),
    error => error.code === 'PERSISTENCE_CAPABILITY_MISSING' &&
      error.capability === 'workflow.durable'
  );
  await runtime.shutdown({ cancelQueued: false });
});


test('disabled durable workflow capability does not attach repositories, recover state, or initialize workflow quotas', async () => {
  let recoveryCalls = 0;
  let quotaCalls = 0;
  const persistence = {
    isAsync: true,
    db: {},
    events: {
      async appendMissionEvent() {},
      async findByAggregateId() { recoveryCalls += 1; return []; }
    },
    workflows: {
      async findAll() { recoveryCalls += 1; return []; },
      async findById() { recoveryCalls += 1; return null; },
      async repair() { recoveryCalls += 1; return null; }
    },
    workflowLeases: {},
    tenantQuotas: {
      async ensureTenant() { quotaCalls += 1; }
    }
  };
  const coordinator = new RuntimeInfrastructureCoordinator({
    persistence,
    tenantId: 'tenant-disabled-workflows',
    deferStartup: true,
    workflowPersistenceEnabled: false
  });

  assert.equal(coordinator.workflowRepository, null);
  assert.equal(coordinator.missionEventSink, null);
  assert.equal(coordinator.missionEventRecovery, null);
  assert.equal(coordinator.tenantQuotaRepository, null);
  assert.notEqual(coordinator.workflowScheduler.async, true);
  await coordinator.start();
  assert.equal(recoveryCalls, 0);
  assert.equal(quotaCalls, 0);
  await coordinator.shutdown();
});


test('concrete persistence runtime defers startup side effects until interface verification', async () => {
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const {
    resolvePersistenceCapabilities,
    verifyPersistenceAdapter
  } = require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  let quotaInitializations = 0;
  const persistence = {
    health: () => ({ adapter: 'postgres' }),
    isAsync: true,
    db: {},
    executions: { findById() {}, insert() {}, update() {} },
    events: { append() {}, appendMissionEvent() {}, findByAggregateId() {} },
    idempotency: { begin() {}, complete() {}, fail() {} },
    workflows: { createWithEvents() {}, save() {}, findById() {}, findAll() {} },
    workflowLeases: {
      tryAcquire() {}, save() {}, renewIfOwned() {}, findByWorkflowId() {}, delete() {}
    },
    tenantQuotas: {
      async ensureTenant() { quotaInitializations += 1; }
    }
  };
  const resolved = resolvePersistenceCapabilities({
    adapter: 'postgres',
    profile: 'postgres',
    enabledCapabilities: ['workflow.durable']
  });
  const runtime = new OrientRuntime({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: { async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; } },
    persistence,
    persistenceCapabilities: resolved
  });

  assert.equal(quotaInitializations, 0);
  assert.equal(runtime.infrastructureCoordinator.started, false);
  await assert.rejects(
    runtime.start(),
    error => error.code === 'PERSISTENCE_CAPABILITY_CONTRACT_UNVERIFIED'
  );
  assert.equal(quotaInitializations, 0);

  runtime.persistenceCapabilities = verifyPersistenceAdapter({
    adapter: 'postgres',
    persistence,
    resolved
  });
  await runtime.start();
  assert.equal(quotaInitializations, 1);
  await runtime.shutdown({ cancelQueued: false });
});


test('ephemeral-only runtime never writes workflow events through the persistence adapter', async t => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-ephemeral-workflow-'));
  t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));

  const persistenceRuntime = createPersistence({
    persistenceMode: 'json',
    persistenceProfile: 'local',
    enabledPersistenceCapabilities: ['workflow.ephemeral'],
    agentDataDirectory: dataDirectory
  });
  const persistenceCapabilities = persistenceRuntime.verify();
  const runtime = new (require('../../../../src/core/runtime/orient-runtime'))({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: {
      async plan() {
        return { plan: { steps: [] }, validation: { valid: true, steps: [] } };
      }
    },
    persistence: persistenceRuntime.adapter,
    persistenceCapabilities
  });
  t.after(async () => {
    await runtime.shutdown({ cancelQueued: false });
    await persistenceRuntime.close();
  });

  runtime.workflowExecutionCoordinator.executeRequest = async () => ({ completed: true });

  assert.equal(persistenceCapabilities.capabilities['workflow.durable'].enabled, false);
  assert.equal(persistenceCapabilities.capabilities['workflow.ephemeral'].enabled, true);
  assert.equal(runtime.infrastructureCoordinator.missionEventSink, null);
  assert.equal(runtime.workflowExecutionCoordinator.missionEventSink, null);
  assert.equal(runtime.workflowExecutionCoordinator.persistence, null);

  const result = await runtime.executeWorkflow('ephemeral workflow request');

  assert.deepEqual(result, { completed: true });
  const { jsonPrincipal } = require('../../../helpers/json-persistence-principal');
  const persistencePrincipal = jsonPrincipal('local', 'local');
  assert.deepEqual(persistenceRuntime.adapter.events.findAll({ persistencePrincipal }), []);
  assert.deepEqual(persistenceRuntime.adapter.events.read(), []);
  assert.equal(persistenceRuntime.adapter.workflows, undefined);
  assert.equal(persistenceRuntime.adapter.workflowLeases, undefined);
});
