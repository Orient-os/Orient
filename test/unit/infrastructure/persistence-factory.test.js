const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createPersistence = require('../../../src/infrastructure/persistence/persistence-factory');

test('persistence factory defaults to local JSON without database configuration', async t => {
  const agentDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-test-data-'));
  t.after(() => fs.rmSync(agentDataDirectory, { recursive: true, force: true }));

  const runtime = createPersistence({
    persistenceMode: 'json',
    agentDataDirectory
  });

  assert.equal(runtime.adapter.health().adapter, 'json');
  assert.equal(runtime.resolvedCapabilities.capabilities['execution.cancellation'].enabled, false);
  await runtime.close();
});

test('persistence factory fails closed when PostgreSQL mode has no URL', () => {
  assert.throws(
    () => createPersistence({
      persistenceMode: 'postgres',
      databaseUrl: ''
    }),
    error => error.message.includes('ORIENT_PERSISTENCE=postgres requires ORIENT_DATABASE_URL')
  );
});

test('persistence factory does not silently downgrade PostgreSQL mode', () => {
  assert.throws(
    () => createPersistence({
      persistenceMode: 'postgres',
      databaseUrl: ''
    }),
    error => !error.message.includes('json')
  );
});


test('JSON persistence passes the trusted preflight and constructed adapter interface contract', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-persistence-contract-'));
  try {
    const runtime = createPersistence({
      persistenceMode: 'json',
      persistenceProfile: 'local',
      agentDataDirectory: directory
    });
    assert.equal(runtime.resolvedCapabilities.contractVersion, '1.0.0');
    const verification = runtime.verify();
    assert.equal(verification.interfacesVerified, true);
    assert.equal(verification.guaranteesVerified, false);
    runtime.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('persistence verification rejects an adapter without the atomic aggregate commit contract', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-persistence-atomic-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const mode of ['json', 'sqlite']) {
    const runtime = createPersistence({
      persistenceMode: mode,
      persistenceProfile: 'local',
      agentDataDirectory: path.join(root, mode)
    });
    runtime.adapter.commitExecutionAggregate = undefined;
    assert.throws(
      () => runtime.verify(),
      error => error.code === 'PERSISTENCE_CAPABILITY_MISMATCH' &&
        error.guarantee === 'commitExecutionAggregate' &&
        error.expected === 'function' &&
        error.actual === 'undefined'
    );
    await runtime.close();
  }
});

test('SQLite rejects an unsupported optional capability before opening a database or applying migrations', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-preflight-'));
  const filePath = path.join(directory, 'must-not-exist.db');
  try {
    assert.throws(
      () => createPersistence({
        persistenceMode: 'sqlite',
        persistenceProfile: 'local',
        databaseFile: filePath,
        agentDataDirectory: directory,
        enabledPersistenceCapabilities: ['execution.resumeLease']
      }),
      error => error.code === 'PERSISTENCE_CAPABILITY_MISSING' &&
        error.capability === 'execution.resumeLease' &&
        error.phase === 'preflight'
    );
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown requested capabilities fail closed during preflight', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-unused-contract-'));
  try {
    assert.throws(
      () => createPersistence({
        persistenceMode: 'json',
        enabledPersistenceCapabilities: ['invented.capability'],
        agentDataDirectory: path.join(temporaryRoot, 'data')
      }),
      error => error.code === 'PERSISTENCE_CAPABILITY_MISSING'
    );
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});


test('persistence constructor failures return a structured initialization diagnostic', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-persistence-init-failure-'));
  const blockedDirectory = path.join(root, 'not-a-directory');
  fs.writeFileSync(blockedDirectory, 'file');
  try {
    assert.throws(
      () => createPersistence({
        persistenceMode: 'json',
        persistenceProfile: 'local',
        enabledPersistenceCapabilities: ['workflow.ephemeral'],
        agentDataDirectory: blockedDirectory
      }),
      error => error.code === 'PERSISTENCE_INITIALIZATION_FAILED' &&
        error.phase === 'initialization' &&
        error.adapter === 'json' &&
        error.actual === 'EEXIST'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite default configuration does not request unsupported ephemeral workflows', () => {
  const env = { ...process.env, ORIENT_PERSISTENCE: 'sqlite' };
  delete env.ORIENT_PERSISTENCE_CAPABILITIES;
  delete env.ORIENT_PERSISTENCE_PROFILE;
  const script = `
    const config = require('./src/core/config');
    const { preflightPersistence } = require('./src/infrastructure/persistence/contracts/persistence-adapter-contract');
    const resolved = preflightPersistence({
      mode: config.persistenceMode,
      profile: config.persistenceProfile,
      enabledCapabilities: config.enabledPersistenceCapabilities
    });
    process.stdout.write(JSON.stringify({
      enabled: config.enabledPersistenceCapabilities,
      durable: resolved.capabilities['workflow.durable'].enabled,
      ephemeral: resolved.capabilities['workflow.ephemeral'].enabled
    }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: process.cwd(),
    env,
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    enabled: [],
    durable: false,
    ephemeral: false
  });
});


test('JSON persistence exposes no durable workflow repositories', async t => {
  const agentDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-ephemeral-'));
  t.after(() => fs.rmSync(agentDataDirectory, { recursive: true, force: true }));
  const runtime = createPersistence({ persistenceMode: 'json', agentDataDirectory });
  assert.equal(runtime.adapter.workflows, undefined);
  assert.equal(runtime.adapter.workflowLeases, undefined);
  await runtime.close();
});
