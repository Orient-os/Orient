const test = require('node:test');
const assert = require('node:assert/strict');

const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const JsonPersistence = require('../../../../src/infrastructure/persistence/json-persistence');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const baseConfig = {
  persistenceMode: 'json',
  agentDataDirectory: path.join(os.tmpdir(), 'orient-persistence-factory-test'),
  databaseUrl: '',
  databasePoolMax: 2,
  databaseIdleTimeoutMs: 1000,
  databaseConnectionTimeoutMs: 1000
};

test('persistence factory selects JSON explicitly', () => {
  const result = createPersistence({ ...baseConfig, persistenceMode: 'json' });

  assert.ok(result.adapter instanceof JsonPersistence);
  assert.equal(typeof result.close, 'function');
});

test('persistence factory defaults to JSON when mode is omitted', () => {
  const { persistenceMode, ...config } = baseConfig;
  const result = createPersistence(config);

  assert.ok(result.adapter instanceof JsonPersistence);
});

test('JSON persistence health exposes the durable approvals repository', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-health-'));
  const result = createPersistence({ ...baseConfig, agentDataDirectory: directory });
  try {
    const health = result.adapter.health();
    assert.equal(health.adapter, 'json');
    assert.equal(health.repositories.approvals, true);
  } finally {
    await result.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('persistence factory rejects unknown modes instead of silently falling back to JSON', () => {
  for (const persistenceMode of ['postgress', 'unexpected', 'JSON', 'POSTGRES']) {
    assert.throws(
      () => createPersistence({ ...baseConfig, persistenceMode }),
      error => error.code === 'PERSISTENCE_MODE_UNSUPPORTED',
      persistenceMode
    );
  }
});

test('persistence factory requires a database URL for PostgreSQL mode', () => {
  assert.throws(
    () => createPersistence({ ...baseConfig, persistenceMode: 'postgres', databaseUrl: '' }),
    error => error.code === 'PERSISTENCE_DATABASE_URL_REQUIRED'
  );
});


test('persistence factory selects SQLite with durable memory repositories', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-factory-sqlite-'));
  const filePath = path.join(directory, 'memory.db');
  const result = createPersistence({ ...baseConfig, persistenceMode: 'sqlite', databaseFile: filePath });
  try {
    assert.equal(result.adapter.health().adapter, 'sqlite');
    assert.equal(result.adapter.health().repositories.memory, true);
    assert.equal(typeof result.adapter.memory.findAll, 'function');
    assert.equal(typeof result.adapter.memoryAudit.append, 'function');
    assert.equal(typeof result.adapter.memoryTransactionCoordinator.run, 'function');
  } finally {
    await result.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
