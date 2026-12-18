'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolvePersistenceCapabilities } =
  require('../../../../src/core/persistence/contracts/persistence-capability-validator');

test('trusted JSON manifest resolves the required core contract', () => {
  const resolved = resolvePersistenceCapabilities({ adapter: 'json', profile: 'local' });
  assert.equal(resolved.contractVersion, '1.0.0');
  assert.ok(resolved.guarantees.includes('idempotency.terminal.protection'));
  assert.equal(resolved.capabilities['approval.durable'].status, 'SUPPORTED');
  assert.equal(resolved.capabilities['approval.durable'].enabled, false);
  assert.equal(resolved.capabilities['execution.cancellation'].enabled, false);
});

test('a degraded optional capability is disabled unless explicitly requested', () => {
  const resolved = resolvePersistenceCapabilities({ adapter: 'json', profile: 'local' });
  assert.equal(resolved.capabilities['workflow.ephemeral'].status, 'DEGRADED');
  assert.equal(resolved.capabilities['workflow.ephemeral'].enabled, false);
});

test('a profile-approved degraded capability can be explicitly enabled', () => {
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['workflow.ephemeral']
  });
  assert.equal(resolved.capabilities['workflow.ephemeral'].enabled, true);
});

test('JSON durable approvals are opt-in and declare immutable decision interfaces', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  const declaration = MANIFESTS.json.capabilities['approval.durable'];
  assert.equal(declaration.status, 'SUPPORTED');
  assert.ok(declaration.guarantees.includes('approval.decision.atomicity'));
  assert.deepEqual(declaration.interfaces, [
    'approvals.findByExecution', 'approvals.findPending', 'approvals.save',
    'approvals.findById', 'approvals.consume', 'approvals.recordDecision'
  ]);
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['approval.durable']
  });
  assert.equal(resolved.capabilities['approval.durable'].enabled, true);
  assert.ok(
    resolved.capabilities['approval.durable']
      .guaranteeEvidence['approval.decision.atomicity'].length > 0
  );
});

test('JSON resume leases are opt-in tenant-scoped leaseId tokens, not owner or version leases', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  const declaration = MANIFESTS.json.capabilities['execution.resumeLease'];
  assert.equal(declaration.status, 'SUPPORTED');
  assert.ok(declaration.guarantees.includes('execution.resume.tenant-lease-exclusion'));
  assert.equal(declaration.guarantees.includes('execution.resume.lease-ownership'), false);
  assert.deepEqual(declaration.interfaces, [
    'checkpoints.acquireResumeLease', 'checkpoints.renewResumeLease',
    'checkpoints.releaseResumeLease'
  ]);
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['execution.resumeLease']
  });
  assert.equal(resolved.capabilities['execution.resumeLease'].enabled, true);
  const evidence = resolved.capabilities['execution.resumeLease']
    .guaranteeEvidence['execution.resume.tenant-lease-exclusion'];
  assert.ok(evidence.length > 0);
  assert.ok(evidence.some(item =>
    item.testName === 'JSON resume lease is tenant-scoped and renews or releases only with its opaque leaseId token'
  ));
});

test('Postgres resume leases document tenant-scoped leaseId semantics without owner or version claims', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  const declaration = MANIFESTS.postgres.capabilities['execution.resumeLease'];
  assert.equal(declaration.status, 'SUPPORTED');
  assert.ok(declaration.guarantees.includes('execution.resume.tenant-lease-exclusion'));
  assert.equal(declaration.guarantees.includes('execution.resume.lease-ownership'), false);
  const resolved = resolvePersistenceCapabilities({
    adapter: 'postgres',
    profile: 'postgres',
    enabledCapabilities: ['execution.resumeLease']
  });
  const evidence = resolved.capabilities['execution.resumeLease']
    .guaranteeEvidence['execution.resume.tenant-lease-exclusion'];
  assert.ok(evidence.length > 0);
  assert.ok(evidence.some(item =>
    item.testName === 'PostgreSQL resume leases are tenant-scoped and renew or release only with the current leaseId token'
  ));
});

test('unsupported optional capabilities cannot be enabled', () => {
  assert.throws(
    () => resolvePersistenceCapabilities({
      adapter: 'json',
      profile: 'local',
      enabledCapabilities: ['worker.fencing']
    }),
    error => error.code === 'PERSISTENCE_CAPABILITY_MISSING' &&
      error.capability === 'worker.fencing'
  );
});

test('SQLite satisfies the core terminal idempotency guarantee after compare-and-set hardening', () => {
  const resolved = resolvePersistenceCapabilities({ adapter: 'sqlite', profile: 'local' });
  assert.ok(resolved.guarantees.includes('idempotency.terminal.protection'));
});

test('unknown adapter and unknown profile fail closed', () => {
  assert.throws(
    () => resolvePersistenceCapabilities({ adapter: 'unknown', profile: 'local' }),
    error => error.code === 'PERSISTENCE_MANIFEST_INVALID'
  );
  assert.throws(
    () => resolvePersistenceCapabilities({ adapter: 'json', profile: 'missing' }),
    error => error.code === 'PERSISTENCE_PROFILE_INCOMPATIBLE'
  );
});


test('every SUPPORTED capability declares concrete repository operations', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  for (const manifest of Object.values(MANIFESTS)) {
    for (const [name, declaration] of Object.entries(manifest.capabilities)) {
      if (declaration.status !== 'SUPPORTED') continue;
      assert.ok(declaration.interfaces.length > 0,
        `${manifest.adapter}.${name} must declare required interfaces`);
      assert.equal(new Set(declaration.interfaces).size, declaration.interfaces.length,
        `${manifest.adapter}.${name} must not repeat interface requirements`);
      for (const interfaceName of declaration.interfaces) {
        assert.match(interfaceName, /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/,
          `${manifest.adapter}.${name} has an invalid interface path: ${interfaceName}`);
      }
    }
  }
});

test('pre-initialization verification rejects an enabled capability with a missing declared operation', () => {
  const { verifyPersistenceAdapter } =
    require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['execution.cancellation']
  });
  const persistence = {
    executions: { findById() {}, insert() {}, update() {} , requestCancellation() {} },
    events: { append() {} },
    idempotency: { begin() {}, complete() {}, fail() {} },
    async commitExecutionAggregate() {}
  };
  assert.throws(
    () => verifyPersistenceAdapter({
      adapter: 'json',
      persistence: { ...persistence, executions: { findById() {}, insert() {}, update() {} } },
      resolved
    }),
    error => error.code === 'PERSISTENCE_CAPABILITY_MISMATCH' &&
      error.capability === 'execution.cancellation' &&
      error.guarantee === 'executions.requestCancellation'
  );
});



test('pre-initialization verification rejects a concrete adapter without the atomic aggregate commit contract', () => {
  const { verifyPersistenceAdapter } =
    require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local'
  });
  assert.throws(
    () => verifyPersistenceAdapter({
      adapter: 'json',
      resolved,
      persistence: {
        executions: { findById() {}, insert() {}, update() {} },
        events: { append() {} },
        idempotency: { begin() {}, complete() {}, fail() {} }
      }
    }),
    error => error.code === 'PERSISTENCE_CAPABILITY_MISMATCH' &&
      error.guarantee === 'commitExecutionAggregate' &&
      error.expected === 'function' &&
      error.actual === 'undefined'
  );
});

test('enabled atomic execution commit capability verifies against a top-level aggregate commit method', () => {
  const { verifyPersistenceAdapter } =
    require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['execution.atomicCommit']
  });
  const verification = verifyPersistenceAdapter({
    adapter: 'json',
    resolved,
    persistence: {
      executions: { findById() {}, insert() {}, update() {} },
      events: { append() {} },
      idempotency: { begin() {}, complete() {}, fail() {} },
      async commitExecutionAggregate() {}
    }
  });
  assert.equal(verification.interfacesVerified, true);
  assert.equal(verification.capabilities['execution.atomicCommit'].enabled, true);
});

test('atomic execution commit capability is declared for JSON and SQLite and linked to behavioral evidence', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  assert.equal(MANIFESTS.json.capabilities['execution.atomicCommit'].status, 'SUPPORTED');
  assert.equal(MANIFESTS.sqlite.capabilities['execution.atomicCommit'].status, 'SUPPORTED');
  assert.equal(MANIFESTS.postgres.capabilities['execution.atomicCommit'].status, 'UNSUPPORTED');
  assert.ok(MANIFESTS.json.capabilities['execution.atomicCommit'].guarantees.includes('execution.aggregate.atomicity'));
  assert.ok(MANIFESTS.sqlite.capabilities['execution.atomicCommit'].guarantees.includes('execution.aggregate.atomicity'));
  assert.deepEqual(
    MANIFESTS.json.capabilities['execution.atomicCommit'].interfaces,
    ['persistence.commitExecutionAggregate']
  );
  assert.deepEqual(
    MANIFESTS.sqlite.capabilities['execution.atomicCommit'].interfaces,
    ['persistence.commitExecutionAggregate']
  );
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['execution.atomicCommit']
  });
  assert.equal(resolved.capabilities['execution.atomicCommit'].enabled, true);
  assert.deepEqual(
    resolved.capabilities['execution.atomicCommit'].requiredGuarantees,
    ['execution.aggregate.atomicity']
  );
  assert.ok(
    resolved.capabilities['execution.atomicCommit']
      .guaranteeEvidence['execution.aggregate.atomicity'].length > 0
  );
});



test('pre-initialization interface checks do not claim behavioral guarantees are proven', () => {
  const {
    resolvePersistenceCapabilities: resolve,
    verifyPersistenceAdapter
  } = require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const resolved = resolve({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['execution.cancellation']
  });
  const persistence = {
    executions: { findById() {}, insert() {}, update() {}, requestCancellation() {} },
    events: { append() {} },
    idempotency: { begin() {}, complete() {}, fail() {} },
    async commitExecutionAggregate() {}
  };

  const verification = verifyPersistenceAdapter({
    adapter: 'json',
    persistence,
    resolved
  });

  assert.equal(verification.interfacesVerified, true);
  assert.equal(verification.guaranteesVerified, false);
  assert.equal(verification.verified, undefined);
  assert.equal(
    verification.guaranteeVerification['execution.cancellation:execution.cancellation.durability'].status,
    'unverified'
  );
  for (const guarantee of resolved.guarantees) {
    assert.equal(verification.guaranteeVerification[guarantee].status, 'unverified');
    assert.ok(verification.guaranteeVerification[guarantee].evidence.length > 0);
    assert.match(verification.guaranteeVerification[guarantee].reason, /strict-ci/);
  }
});


test('every core persistence guarantee is linked to an existing adapter-specific behavioral test', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { EVIDENCE } = require('../../../../src/core/persistence/contracts/persistence-guarantee-evidence');
  const { getCoreGuarantees } = require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const root = path.resolve(__dirname, '../../../..');
  const guarantees = getCoreGuarantees();

  for (const adapter of ['json', 'sqlite', 'postgres']) {
    for (const guarantee of guarantees) {
      const evidence = EVIDENCE[adapter]?.[guarantee];
      assert.ok(Array.isArray(evidence) && evidence.length > 0,
        `${adapter}.${guarantee} must link behavioral evidence`);
      for (const item of evidence) {
        const absolutePath = path.join(root, item.file);
        assert.equal(fs.existsSync(absolutePath), true, `missing evidence file: ${item.file}`);
        assert.ok(fs.readFileSync(absolutePath, 'utf8').includes(item.testName),
          `missing behavioral test "${item.testName}" in ${item.file}`);
      }
    }
  }
});


test('supported optional capabilities remain disabled until explicitly requested', () => {
  for (const adapter of ['json', 'sqlite', 'postgres']) {
    const resolved = resolvePersistenceCapabilities({ adapter, profile: adapter === 'postgres' ? 'postgres' : 'local' });
    for (const capability of Object.values(resolved.capabilities)) {
      assert.equal(capability.enabled, false, adapter + ' must not auto-enable optional capabilities');
    }
  }
});

test('explicitly enabled capabilities require their profile guarantees and adapter-specific evidence', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  const { CAPABILITY_EVIDENCE } = require('../../../../src/core/persistence/contracts/persistence-guarantee-evidence');
  const profiles = { json: 'local', sqlite: 'local', postgres: 'postgres' };
  for (const [adapter, manifest] of Object.entries(MANIFESTS)) {
    for (const [name, declaration] of Object.entries(manifest.capabilities)) {
      if (declaration.status === 'UNSUPPORTED') continue;
      const resolved = resolvePersistenceCapabilities({
        adapter,
        profile: profiles[adapter],
        enabledCapabilities: [name]
      });
      assert.equal(resolved.capabilities[name].enabled, true, adapter + '.' + name);
      assert.ok(resolved.capabilities[name].requiredGuarantees.length > 0,
        adapter + '.' + name + ' must require feature guarantees');
      for (const guarantee of resolved.capabilities[name].requiredGuarantees) {
        assert.ok(declaration.guarantees.includes(guarantee),
          adapter + '.' + name + ' must declare ' + guarantee);
        assert.ok(CAPABILITY_EVIDENCE[adapter]?.[name]?.[guarantee]?.length > 0,
          adapter + '.' + name + ' must link evidence for ' + guarantee);
      }
    }
  }
});

test('JSON ephemeral workflow capability is explicitly degraded and never claims durable storage', () => {
  const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
  const declaration = MANIFESTS.json.capabilities['workflow.ephemeral'];
  assert.equal(declaration.status, 'DEGRADED');
  assert.ok(declaration.guarantees.includes('workflow.persistence.ephemeral'));
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['workflow.ephemeral']
  });
  assert.equal(resolved.capabilities['workflow.ephemeral'].enabled, true);
  assert.equal(resolved.capabilities['workflow.ephemeral'].status, 'DEGRADED');
  assert.equal(resolved.capabilities['workflow.ephemeral'].guaranteeEvidence['workflow.persistence.ephemeral'].length, 1);
});

test('duplicate enabled capability declarations fail closed', () => {
  assert.throws(
    () => resolvePersistenceCapabilities({
      adapter: 'json',
      profile: 'local',
      enabledCapabilities: ['execution.cancellation', 'execution.cancellation']
    }),
    error => error.code === 'PERSISTENCE_MANIFEST_INVALID'
  );
});


test('preflight and verified contracts are identity-trusted and cannot be forged by freezing a copy', () => {
  const {
    resolvePersistenceCapabilities: resolve,
    verifyPersistenceAdapter,
    isTrustedPersistenceContract
  } = require('../../../../src/core/persistence/contracts/persistence-capability-validator');
  const resolved = resolve({ adapter: 'json', profile: 'local' });
  assert.equal(isTrustedPersistenceContract(resolved), true);
  const forged = Object.freeze({ ...resolved });
  assert.equal(isTrustedPersistenceContract(forged), false);
  assert.throws(
    () => verifyPersistenceAdapter({
      adapter: 'json',
      persistence: {
        executions: { findById() {}, insert() {}, update() {} },
        events: { append() {} },
        idempotency: { begin() {}, complete() {}, fail() {} },
        async commitExecutionAggregate() {}
      },
      resolved: forged
    }),
    error => error.code === 'PERSISTENCE_CAPABILITY_CONTRACT_REQUIRED'
  );
  const verified = verifyPersistenceAdapter({
    adapter: 'json',
    persistence: {
      executions: { findById() {}, insert() {}, update() {} },
      events: { append() {} },
      idempotency: { begin() {}, complete() {}, fail() {} },
      async commitExecutionAggregate() {}
    },
    resolved
  });
  assert.equal(isTrustedPersistenceContract(verified), true);
});

test('runtime rejects a concrete persistence adapter without its frozen preflight contract', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const JsonPersistence = require('../../../../src/infrastructure/persistence/json-persistence');
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-runtime-contract-required-'));
  try {
    const persistence = new JsonPersistence({ dataDirectory: directory });
    assert.throws(
      () => new OrientRuntime({
        toolRegistry: { requireAuthorization() {} },
        agentOrchestrator: { async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; } },
        persistence
      }),
      error => error.code === 'PERSISTENCE_CAPABILITY_CONTRACT_REQUIRED' &&
        error.phase === 'runtime-construction'
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime refuses startup until concrete persistence interfaces are verified', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const JsonPersistence = require('../../../../src/infrastructure/persistence/json-persistence');
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-runtime-contract-unverified-'));
  try {
    const persistence = new JsonPersistence({ dataDirectory: directory });
    const resolved = resolvePersistenceCapabilities({ adapter: 'json', profile: 'local' });
    const runtime = new OrientRuntime({
      toolRegistry: { requireAuthorization() {} },
      agentOrchestrator: { async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; } },
      persistence,
      persistenceCapabilities: resolved,
      deferPersistenceStartup: true
    });
    await assert.rejects(
      runtime.start(),
      error => error.code === 'PERSISTENCE_CAPABILITY_CONTRACT_UNVERIFIED' &&
        error.phase === 'runtime-start'
    );
    await runtime.shutdown({ cancelQueued: false });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('every optional capability guarantee maps to an existing named behavioral test', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { CAPABILITY_EVIDENCE } = require('../../../../src/core/persistence/contracts/persistence-guarantee-evidence');
  const root = path.resolve(__dirname, '../../../..');
  for (const [adapter, capabilities] of Object.entries(CAPABILITY_EVIDENCE)) {
    for (const [capability, guarantees] of Object.entries(capabilities)) {
      for (const [guarantee, evidence] of Object.entries(guarantees)) {
        assert.ok(Array.isArray(evidence) && evidence.length > 0,
          adapter + '.' + capability + '.' + guarantee + ' must have evidence');
        for (const item of evidence) {
          const file = path.resolve(root, item.file);
          assert.ok(file.startsWith(root + path.sep), 'evidence path must remain inside the repository');
          assert.equal(fs.existsSync(file), true, 'missing evidence file: ' + item.file);
          assert.ok(fs.readFileSync(file, 'utf8').includes(item.testName),
            'missing behavioral test "' + item.testName + '" in ' + item.file);
        }
      }
    }
  }
});


test('runtime does not instantiate durable approval services when the capability is not explicitly enabled', () => {
  const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
  const persistence = {
    approvals: {
      async findById() { return null; },
      async save() { return null; }
    }
  };
  const runtime = new OrientRuntime({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: { async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; } },
    persistence,
    persistenceCapabilities: resolvePersistenceCapabilities({ adapter: 'sqlite', profile: 'local' })
  });
  assert.equal(runtime.approvalService, null);
  runtime.shutdown({ cancelQueued: false });
});


test('all profile requirement policies and guarantee lists are immutable', () => {
  const profiles = require('../../../../src/core/persistence/contracts/persistence-profile-requirements');
  for (const [profileName, profile] of Object.entries(profiles)) {
    assert.equal(Object.isFrozen(profile), true, profileName + ' profile must be frozen');
    assert.equal(Object.isFrozen(profile.requiredGuarantees), true,
      profileName + ' core guarantee list must be frozen');
    assert.equal(Object.isFrozen(profile.optionalCapabilities), true,
      profileName + ' capability policy map must be frozen');
    for (const [capability, policy] of Object.entries(profile.optionalCapabilities)) {
      assert.equal(Object.isFrozen(policy), true, profileName + '.' + capability + ' policy must be frozen');
      assert.equal(Object.isFrozen(policy.requiredGuarantees), true,
        profileName + '.' + capability + ' guarantee list must be frozen');
    }
  }
});
