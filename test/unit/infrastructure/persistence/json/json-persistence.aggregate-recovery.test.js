'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JsonPersistence = require('../../../../../src/infrastructure/persistence/json-persistence');
const { withJsonPersistencePrincipal, jsonPrincipal } = require('../../../../helpers/json-persistence-principal');

const AGGREGATE_FILES = ['executions.json', 'events.json', 'checkpoints.json'];
const JOURNAL_FILE = 'execution-aggregate-journal.json';

function createRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-aggregate-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopedPersistence(root) {
  return withJsonPersistencePrincipal(
    new JsonPersistence({ rootDir: root }),
    jsonPrincipal()
  );
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function captureBeforeImages(root) {
  return AGGREGATE_FILES.map(name => {
    const filePath = path.join(root, name);
    if (!fs.existsSync(filePath)) {
      return { name, exists: false, bytes: null, byteLength: 0, sha256: null };
    }
    const bytes = fs.readFileSync(filePath);
    return {
      name,
      exists: true,
      bytes: bytes.toString('base64'),
      byteLength: bytes.length,
      sha256: sha256(bytes)
    };
  });
}

function journalFor(state, beforeImages) {
  return {
    version: 1,
    state,
    transactionId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    beforeImages
  };
}

function writeJournal(root, journal) {
  const journalPath = path.join(root, JOURNAL_FILE);
  fs.writeFileSync(journalPath, JSON.stringify(journal) + '\n', { mode: 0o600 });
  return journalPath;
}

function seedState(root) {
  const persistence = scopedPersistence(root);
  const tenantId = 'tenant-a';
  const execution = {
    executionId: 'exec-original',
    tenantId,
    status: 'created',
    metadata: { tenantId }
  };
  persistence.executions.insert(execution, { tenantId });
  persistence.events.appendMany([{
    id: 'event-original',
    executionId: 'exec-original',
    type: 'execution.started',
    data: { tenantId }
  }], { tenantId });
  persistence.checkpoints.save(execution, { tenantId, reason: 'initial' });
  return persistence;
}

function writeNextState(persistence, tenantId = 'tenant-a') {
  persistence.executions.update('exec-original', {
    status: 'running',
    metadata: { tenantId }
  }, { tenantId });
  persistence.events.appendMany([{
    id: 'event-new',
    executionId: 'exec-original',
    type: 'execution.progress',
    data: { tenantId }
  }], { tenantId });
  persistence.checkpoints.save({
    executionId: 'exec-original',
    tenantId,
    status: 'running',
    metadata: { tenantId }
  }, { tenantId, reason: 'step_completed' });
}

function readState(persistence, tenantId = 'tenant-a') {
  return {
    status: persistence.executions.findById('exec-original', { tenantId })?.status,
    eventIds: persistence.events
      .findByExecutionId('exec-original', { tenantId })
      .map(event => event.id),
    checkpointSequence: persistence.checkpoints
      .findLatest('exec-original', { tenantId })?.sequence,
    checkpointStatus: persistence.checkpoints
      .findLatest('exec-original', { tenantId })?.snapshot?.status
  };
}

test('prepared aggregate journal restores all before-images on restart', t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const beforeImages = captureBeforeImages(root);
  writeNextState(persistence);
  const journalPath = writeJournal(root, journalFor('prepared', beforeImages));

  const recovered = scopedPersistence(root);

  assert.deepEqual(readState(recovered), {
    status: 'created',
    eventIds: ['event-original'],
    checkpointSequence: 1,
    checkpointStatus: 'created'
  });
  assert.equal(fs.existsSync(journalPath), false);
});

test('committed aggregate journal preserves committed state and clears the journal', t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const beforeImages = captureBeforeImages(root);
  writeNextState(persistence);
  const journalPath = writeJournal(root, journalFor('committed', beforeImages));

  const recovered = scopedPersistence(root);

  assert.deepEqual(readState(recovered), {
    status: 'running',
    eventIds: ['event-original', 'event-new'],
    checkpointSequence: 2,
    checkpointStatus: 'running'
  });
  assert.equal(fs.existsSync(journalPath), false);
});

test('corrupt aggregate journal blocks adapter construction', t => {
  const malformedRoot = createRoot(t);
  seedState(malformedRoot);
  const malformedPath = path.join(malformedRoot, JOURNAL_FILE);
  fs.writeFileSync(malformedPath, '{"version":1,', { mode: 0o600 });
  assert.throws(
    () => new JsonPersistence({ rootDir: malformedRoot }),
    error => error.code === 'JSON_AGGREGATE_JOURNAL_CORRUPT'
  );
  assert.equal(fs.existsSync(malformedPath), true);

  const digestRoot = createRoot(t);
  seedState(digestRoot);
  const beforeImages = captureBeforeImages(digestRoot);
  beforeImages[0].sha256 = '0'.repeat(64);
  writeJournal(digestRoot, journalFor('prepared', beforeImages));
  assert.throws(
    () => new JsonPersistence({ rootDir: digestRoot }),
    error => error.code === 'JSON_AGGREGATE_JOURNAL_CORRUPT'
  );
});

test('orphan aggregate temp files are cleaned without changing committed state', t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const beforeImages = captureBeforeImages(root);
  const orphanJournalTemp = path.join(root, JOURNAL_FILE + '.tmp.' + crypto.randomUUID());
  fs.writeFileSync(orphanJournalTemp, JSON.stringify(journalFor('prepared', beforeImages)) + '\n', {
    mode: 0o600
  });
  const orphanRestoreTemp = path.join(root, 'executions.json.restore.' + crypto.randomUUID());
  fs.writeFileSync(orphanRestoreTemp, '[]\n', { mode: 0o600 });

  const recovered = scopedPersistence(root);

  assert.deepEqual(readState(recovered), {
    status: 'created',
    eventIds: ['event-original'],
    checkpointSequence: 1,
    checkpointStatus: 'created'
  });
  assert.equal(fs.existsSync(path.join(root, JOURNAL_FILE)), false);
  assert.equal(fs.existsSync(orphanJournalTemp), false);
  assert.equal(fs.existsSync(orphanRestoreTemp), false);
});

test('production JSON composition rolls back an aggregate commit when checkpoint save fails', async t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const originalSave = persistence.checkpoints.save.bind(persistence.checkpoints);
  persistence.checkpoints.save = () => {
    throw Object.assign(new Error('injected checkpoint failure'), {
      code: 'CHECKPOINT_WRITE_FAILED'
    });
  };

  assert.throws(
    () => persistence.commitExecutionAggregate({
      execution: {
        executionId: 'exec-original',
        tenantId: 'tenant-a',
        status: 'running',
        metadata: { tenantId: 'tenant-a' }
      },
      executionMode: 'update',
      events: [{
        id: 'event-new',
        executionId: 'exec-original',
        type: 'execution.progress',
        data: { tenantId: 'tenant-a' }
      }],
      checkpoint: {
        executionId: 'exec-original',
        tenantId: 'tenant-a',
        status: 'running',
        metadata: { tenantId: 'tenant-a' }
      },
      options: { tenantId: 'tenant-a', reason: 'step_completed' }
    }),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );
  persistence.checkpoints.save = originalSave;

  const recovered = scopedPersistence(root);
  assert.deepEqual(readState(recovered), {
    status: 'created',
    eventIds: ['event-original'],
    checkpointSequence: 1,
    checkpointStatus: 'created'
  });
  assert.equal(fs.existsSync(path.join(root, JOURNAL_FILE)), false);
});

test('aggregate storage with an extra hard link is rejected before journaling', t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const executionsPath = path.join(root, 'executions.json');
  fs.linkSync(executionsPath, executionsPath + '.hardlink');

  assert.throws(
    () => persistence.commitExecutionAggregate({
      execution: {
        executionId: 'exec-original',
        tenantId: 'tenant-a',
        status: 'running',
        metadata: { tenantId: 'tenant-a' }
      },
      executionMode: 'update',
      events: [],
      checkpoint: {
        executionId: 'exec-original',
        tenantId: 'tenant-a',
        status: 'running',
        metadata: { tenantId: 'tenant-a' }
      },
      options: { tenantId: 'tenant-a', reason: 'step_completed' }
    }),
    error => error.code === 'JSON_AGGREGATE_STORAGE_UNSAFE'
  );
  assert.equal(fs.existsSync(path.join(root, JOURNAL_FILE)), false);
});

test('aggregate journal with an extra hard link blocks adapter construction', t => {
  const root = createRoot(t);
  seedState(root);
  const beforeImages = captureBeforeImages(root);
  const journalPath = writeJournal(root, journalFor('prepared', beforeImages));
  fs.linkSync(journalPath, journalPath + '.hardlink');

  assert.throws(
    () => new JsonPersistence({ rootDir: root }),
    error => error.code === 'JSON_AGGREGATE_JOURNAL_CORRUPT'
  );
  assert.equal(fs.existsSync(journalPath), true);
});

test('production JSON composition reads aggregate journal state from the handle', t => {
  const root = createRoot(t);
  const persistence = seedState(root);
  const beforeImages = captureBeforeImages(root);
  writeJournal(root, journalFor('prepared', beforeImages));
  assert.equal(persistence.readAggregateJournalState(), 'prepared');
  writeJournal(root, journalFor('committed', beforeImages));
  assert.equal(persistence.readAggregateJournalState(), 'committed');
});
