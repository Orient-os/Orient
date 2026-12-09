'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MemoryTransactionCoordinator = require('../../../../src/infrastructure/memory/memory-transaction-coordinator');
const { runStartupRecoveryGate } = require('../../../../src/infrastructure/backup/startup-recovery-gate');
const MAX_JOURNAL_BYTES = 1024 * 1024;
const RECOVERY_TOKEN = 'RECOVER-ORIENT-MEMORY-JOURNAL';
const repoRoot = path.resolve(__dirname, '../../../../');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-memory-journal-size-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDataDirectory = path.join(root, 'data', 'agent');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  const memoryFile = path.join(root, 'data', 'memories.json');
  const auditFile = path.join(agentDataDirectory, 'memory-audit.json');
  const journalFile = path.join(agentDataDirectory, 'memory-transaction-journal.json');
  fs.writeFileSync(memoryFile, '[]', { mode: 0o600 });
  fs.writeFileSync(auditFile, '[]', { mode: 0o600 });
  return {
    root, repoRoot: root, agentDataDirectory, memoryFile, auditFile, journalFile,
    ownerDataRoot: path.join(root, '.orient-data'),
    config: { persistenceMode: 'json', dataFile: memoryFile, agentDataDirectory }
  };
}

function runGate(state) {
  return runStartupRecoveryGate({
    repoRoot: state.repoRoot,
    config: state.config,
    ownerDataRoot: state.ownerDataRoot,
    persistenceMode: 'json'
  });
}

function crashDuringTransaction(state, memory, audit) {
  const coordinatorPath = require.resolve('../../../../src/infrastructure/memory/memory-transaction-coordinator');
  const script = [
    `const Coordinator = require(${JSON.stringify(coordinatorPath)});`,
    `const fs = require('node:fs');`,
    `const coordinator = new Coordinator({memoryFile: process.env.MEMORY_FILE, auditFile: process.env.AUDIT_FILE, journalFile: process.env.JOURNAL_FILE});`,
    `coordinator.run(() => { fs.writeFileSync(process.env.MEMORY_FILE, process.env.MEMORY_AFTER); fs.writeFileSync(process.env.AUDIT_FILE, process.env.AUDIT_AFTER); process.exit(79); });`
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MEMORY_FILE: state.memoryFile,
      AUDIT_FILE: state.auditFile,
      JOURNAL_FILE: state.journalFile,
      MEMORY_AFTER: memory,
      AUDIT_AFTER: audit
    }
  });
}

function writeLegacyJournal(state, memoryBefore, auditBefore) {
  const journal = {
    version: 1,
    id: 'legacy-large-memory-journal',
    phase: 'prepared',
    createdAt: '2026-12-01T00:00:00.000Z',
    snapshots: [
      { path: state.memoryFile, exists: true, content: memoryBefore },
      { path: state.auditFile, exists: true, content: auditBefore }
    ]
  };
  fs.writeFileSync(state.journalFile, JSON.stringify(journal), { mode: 0o600 });
  return journal;
}

function runMemoryJournalCommand(state, args) {
  const isolatedBin = path.join(state.root, 'bin');
  const isolatedSrc = path.join(state.root, 'src');
  fs.cpSync(path.join(repoRoot, 'bin'), isolatedBin, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'src'), isolatedSrc, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(state.root, 'package.json'));
  return spawnSync(process.execPath, [
    path.join(isolatedBin, 'orient-data.js'),
    'memory-journal', 'recover',
    '--confirm-recovery', args.confirmation,
    '--reason', args.reason
  ], {
    cwd: state.root,
    encoding: 'utf8',
    env: { ...process.env, ORIENT_DATA_DIR: '', ORIENT_PERSISTENCE: 'json' }
  });
}

test('startup recovers an interrupted transaction after both memory files exceed the journal cap', t => {
  const state = fixture(t);
  const memoryBefore = JSON.stringify({ data: 'm'.repeat(700 * 1024) });
  const auditBefore = JSON.stringify({ data: 'a'.repeat(700 * 1024) });
  fs.writeFileSync(state.memoryFile, memoryBefore, { mode: 0o600 });
  fs.writeFileSync(state.auditFile, auditBefore, { mode: 0o600 });

  const child = crashDuringTransaction(
    state,
    JSON.stringify({ data: 'new-memory' }),
    JSON.stringify({ data: 'new-audit' })
  );
  assert.equal(child.status, 79, child.stderr);
  const result = runGate(state);
  assert.equal(result.recovered, true);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), memoryBefore);
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), auditBefore);
  assert.equal(fs.existsSync(state.journalFile), false);
  assert.equal(fs.existsSync(state.journalFile + '.before.0'), false);
  assert.equal(fs.existsSync(state.journalFile + '.before.1'), false);
});

test('recovery rejects a tampered pre-image before changing either live memory file', t => {
  const state = fixture(t);
  fs.writeFileSync(state.memoryFile, 'memory-before', { mode: 0o600 });
  fs.writeFileSync(state.auditFile, 'audit-before', { mode: 0o600 });
  const child = crashDuringTransaction(state, 'memory-after', 'audit-after');
  assert.equal(child.status, 79, child.stderr);

  const journalBefore = fs.readFileSync(state.journalFile);
  const memoryAfter = fs.readFileSync(state.memoryFile);
  const auditAfter = fs.readFileSync(state.auditFile);
  fs.writeFileSync(state.journalFile + '.before.0', 'tampered-preimage');

  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });
  assert.throws(() => coordinator.recover(), error => {
    assert.equal(error.code, 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID');
    assert.match(error.message, /complete copy of the data directory/);
    assert.match(error.message, /orient-data restore inspect --json/);
    return true;
  });
  assert.deepEqual(fs.readFileSync(state.memoryFile), memoryAfter);
  assert.deepEqual(fs.readFileSync(state.auditFile), auditAfter);
  assert.deepEqual(fs.readFileSync(state.journalFile), journalBefore);
});

test('journal written during a transaction stays below the startup-accepted size cap', t => {
  const state = fixture(t);
  fs.writeFileSync(state.memoryFile, 'm'.repeat(900 * 1024), { mode: 0o600 });
  fs.writeFileSync(state.auditFile, 'a'.repeat(900 * 1024), { mode: 0o600 });
  const child = crashDuringTransaction(state, 'new-memory', 'new-audit');
  assert.equal(child.status, 79, child.stderr);

  const journalBuffer = fs.readFileSync(state.journalFile);
  assert.ok(journalBuffer.length < MAX_JOURNAL_BYTES,
    `journal must be below ${MAX_JOURNAL_BYTES} bytes, got ${journalBuffer.length}`);
  const journal = JSON.parse(journalBuffer.toString('utf8'));
  assert.equal(journal.version, 2);
  assert.ok(journal.snapshots.every(item =>
    typeof item.path === 'string' && typeof item.exists === 'boolean' &&
    Number.isSafeInteger(item.bytes) && /^[a-f0-9]{64}$/.test(item.sha256) &&
    typeof item.preimageFile === 'string' && !Object.hasOwn(item, 'content')));
  for (let index = 0; index < 2; index += 1) {
    assert.equal(fs.existsSync(`${state.journalFile}.before.${index}`), true);
  }
});

test('recovery removes safe orphaned pre-images when no journal was published', t => {
  const state = fixture(t);
  const first = state.journalFile + '.before.0';
  const second = state.journalFile + '.before.1';
  const temporary = first + '.txn.' + process.pid + '.123e4567-e89b-12d3-a456-426614174000';
  fs.writeFileSync(first, 'orphan-memory-before', { mode: 0o600 });
  fs.writeFileSync(second, 'orphan-audit-before', { mode: 0o600 });
  fs.writeFileSync(temporary, 'partial-before-image-write', { mode: 0o600 });

  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });
  assert.deepEqual(coordinator.recover(), { recovered: false, phase: null });
  assert.equal(fs.existsSync(state.journalFile), false);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.existsSync(second), false);
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), '[]');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), '[]');
});

test('recovery refuses unsafe orphaned pre-images without deleting any sidecar', t => {
  const state = fixture(t);
  const first = state.journalFile + '.before.0';
  const second = state.journalFile + '.before.1';
  const temporary = first + '.txn.' + process.pid + '.123e4567-e89b-12d3-a456-426614174000';
  const protectedFile = path.join(state.root, 'protected-user-file');
  fs.writeFileSync(protectedFile, 'must-remain-untouched', { mode: 0o600 });
  fs.symlinkSync(protectedFile, first);
  fs.writeFileSync(second, 'orphan-audit-before', { mode: 0o600 });
  fs.writeFileSync(temporary, 'partial-before-image-write', { mode: 0o600 });

  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });
  assert.throws(() => coordinator.recover(), error => {
    assert.equal(error.code, 'MEMORY_TRANSACTION_ORPHAN_PREIMAGE_UNSAFE');
    return true;
  });
  assert.equal(fs.lstatSync(first).isSymbolicLink(), true);
  assert.equal(fs.existsSync(second), true);
  assert.equal(fs.existsSync(temporary), true);
  assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'must-remain-untouched');
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), '[]');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), '[]');
});

test('an oversized legacy v1 journal blocks startup with a specific recovery instruction', t => {
  const state = fixture(t);
  const memoryBefore = 'm'.repeat(700 * 1024);
  const auditBefore = 'a'.repeat(700 * 1024);
  writeLegacyJournal(state, memoryBefore, auditBefore);
  assert.ok(fs.statSync(state.journalFile).size > MAX_JOURNAL_BYTES);

  assert.throws(() => runGate(state), error => {
    assert.equal(error.code, 'BACKUP_RECOVERY_JOURNAL_TOO_LARGE');
    assert.match(error.message, /orient-data memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL/);
    return true;
  });
  assert.equal(fs.existsSync(state.journalFile), true);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), '[]');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), '[]');
});

test('memory-journal recovery rejects an incorrect confirmation token without changing files', t => {
  const state = fixture(t);
  const beforeMemory = fs.readFileSync(state.memoryFile);
  const beforeAudit = fs.readFileSync(state.auditFile);
  const journal = writeLegacyJournal(state, 'legacy-memory-before', 'legacy-audit-before');
  const beforeJournal = fs.readFileSync(state.journalFile);

  const result = runMemoryJournalCommand(state, {
    confirmation: 'WRONG-TOKEN',
    reason: 'Verify that a wrong confirmation cannot mutate recovery state'
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /BACKUP_MEMORY_JOURNAL_CONFIRMATION_INVALID/);
  assert.deepEqual(fs.readFileSync(state.memoryFile), beforeMemory);
  assert.deepEqual(fs.readFileSync(state.auditFile), beforeAudit);
  assert.deepEqual(fs.readFileSync(state.journalFile), beforeJournal);
  assert.equal(journal.version, 1);
});

test('explicit recovery restores a large legacy v1 journal that startup refuses to read', t => {
  const state = fixture(t);
  const memoryBefore = JSON.stringify({ data: 'm'.repeat(700 * 1024) });
  const auditBefore = JSON.stringify({ data: 'a'.repeat(700 * 1024) });
  fs.writeFileSync(state.memoryFile, 'partially-written-memory', { mode: 0o600 });
  fs.writeFileSync(state.auditFile, 'partially-written-audit', { mode: 0o600 });
  writeLegacyJournal(state, memoryBefore, auditBefore);
  assert.ok(fs.statSync(state.journalFile).size > MAX_JOURNAL_BYTES);

  const result = runMemoryJournalCommand(state, {
    confirmation: RECOVERY_TOKEN,
    reason: 'Recover a preserved legacy v1 memory transaction journal'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"recovered": true/);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), memoryBefore);
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), auditBefore);
  assert.equal(fs.existsSync(state.journalFile), false);
});

test('normal read and run do not inspect sidecar directory permissions when no orphan candidates exist', t => {
  const state = fixture(t);
  fs.chmodSync(state.agentDataDirectory, 0o775);
  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });

  assert.equal(coordinator.read(() => 'read-ok'), 'read-ok');
  assert.equal(coordinator.run(() => {
    fs.writeFileSync(state.memoryFile, 'memory-updated');
    fs.writeFileSync(state.auditFile, 'audit-updated');
    return 'run-ok';
  }), 'run-ok');
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), 'memory-updated');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), 'audit-updated');
});

test('read and run report the exact unexpected before-image-prefixed path', t => {
  const state = fixture(t);
  const unexpected = state.journalFile + '.before.0.bak';
  fs.writeFileSync(unexpected, 'operator-file', { mode: 0o600 });
  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });

  for (const invoke of [
    () => coordinator.read(() => 'must-not-run'),
    () => coordinator.run(() => 'must-not-run')
  ]) {
    assert.throws(invoke, error => {
      assert.equal(error.code, 'MEMORY_TRANSACTION_ORPHAN_PREIMAGE_UNSAFE');
      assert.ok(error.message.includes(unexpected), error.message);
      return true;
    });
  }
  assert.equal(fs.readFileSync(unexpected, 'utf8'), 'operator-file');
});

test('read removes a validated orphan atomic journal temporary when no journal exists', t => {
  const state = fixture(t);
  const temporary = state.journalFile +
    '.txn.' + process.pid + '.123e4567-e89b-12d3-a456-426614174000';
  fs.writeFileSync(temporary, 'partial-journal', { mode: 0o600 });
  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });

  assert.equal(coordinator.read(() => 'read-ok'), 'read-ok');
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), '[]');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), '[]');
});

test('run removes a validated orphan atomic journal temporary before starting a new transaction', t => {
  const state = fixture(t);
  const temporary = state.journalFile +
    '.txn.' + process.pid + '.123e4567-e89b-12d3-a456-426614174000';
  fs.writeFileSync(temporary, 'partial-journal', { mode: 0o600 });
  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });

  assert.equal(coordinator.run(() => {
    fs.writeFileSync(state.memoryFile, 'memory-updated');
    fs.writeFileSync(state.auditFile, 'audit-updated');
    return 'run-ok';
  }), 'run-ok');
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), 'memory-updated');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), 'audit-updated');
});

test('read refuses an unrecognized orphan journal temporary and preserves its exact path', t => {
  const state = fixture(t);
  const unexpected = state.journalFile + '.txn.not-a-generated-temporary';
  fs.writeFileSync(unexpected, 'operator-file', { mode: 0o600 });
  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });

  assert.throws(() => coordinator.read(() => 'must-not-run'), error => {
    assert.equal(error.code, 'MEMORY_TRANSACTION_JOURNAL_TEMP_UNSAFE');
    assert.ok(error.message.includes(unexpected), error.message);
    return true;
  });
  assert.equal(fs.readFileSync(unexpected, 'utf8'), 'operator-file');
});

test('orphan cleanup does not enforce POSIX mode bits on Windows', t => {
  const state = fixture(t);
  const orphan = state.journalFile + '.before.0';
  fs.writeFileSync(orphan, 'orphan-before-image', { mode: 0o666 });
  fs.chmodSync(orphan, 0o666);
  fs.chmodSync(state.agentDataDirectory, 0o777);

  const coordinator = new MemoryTransactionCoordinator({
    memoryFile: state.memoryFile,
    auditFile: state.auditFile,
    journalFile: state.journalFile
  });
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(platformDescriptor && platformDescriptor.configurable,
    'process.platform must be temporarily overridable for the Windows compatibility simulation');

  try {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    assert.equal(coordinator.read(() => 'read-ok'), 'read-ok');
    assert.equal(fs.existsSync(orphan), false);
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
});
