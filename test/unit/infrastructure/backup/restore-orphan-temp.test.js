'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { runStartupRecoveryGate, inspectRecoveryJournals } =
  require('../../../../src/infrastructure/backup/startup-recovery-gate');

const TOKEN = 'RECOVER-ORIENT-RESTORE-ORPHAN';
const RESTORE_ID = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
const SECOND_ID = '8d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c02';

function orphanApi() {
  return require('../../../../src/infrastructure/backup/restore-orphan-temp');
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-orphan-temp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const dataRoot = path.join(repoRoot, 'data');
  const agentDataDirectory = path.join(dataRoot, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  return {
    root, repoRoot, dataRoot, agentDataDirectory, ownerDataRoot,
    dataFile: path.join(dataRoot, 'memories.json'),
    restoreJournal: path.join(agentDataDirectory, 'restore-journal.json'),
    memoryJournal: path.join(agentDataDirectory, 'memory-transaction-journal.json'),
    quarantineDirectory: path.join(agentDataDirectory, '.restore-orphan-quarantine')
  };
}

function orphanName(restoreId = RESTORE_ID, sequence = 1) {
  return '.restore-journal.' + restoreId + '.' + sequence + '.tmp';
}

function writeOrphan(state, { name = orphanName(), content = '{"partial":true}', mode = 0o600 } = {}) {
  const filePath = path.join(state.agentDataDirectory, name);
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
  return filePath;
}

function recoveryContext(state, overrides = {}) {
  return {
    repoRoot: state.repoRoot,
    ownerDataRoot: state.ownerDataRoot,
    dataFile: state.dataFile,
    agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a',
    storageEngine: 'json',
    reason: 'quarantine orphan journal temp after a documented crash',
    confirmation: TOKEN,
    ...overrides
  };
}

function gateContext(state, persistenceMode = 'json') {
  return {
    repoRoot: state.repoRoot,
    ownerDataRoot: state.ownerDataRoot,
    config: {
      persistenceMode,
      defaultTenantId: 'tenant-a',
      dataFile: state.dataFile,
      agentDataDirectory: state.agentDataDirectory
    },
    persistenceMode
  };
}

test('read-only inspection reports a unique orphan restore temp without changing it', t => {
  const state = setup(t);
  const temporary = writeOrphan(state);
  const before = fs.readFileSync(temporary);
  const report = orphanApi().inspectOrphanRestoreTemps(state.agentDataDirectory);
  assert.equal(report.present, true);
  assert.equal(report.recoverable, true);
  assert.equal(report.count, 1);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].name, path.basename(temporary));
  assert.equal(report.candidates[0].path, temporary);
  assert.equal(report.candidates[0].restoreId, RESTORE_ID);
  assert.equal(report.candidates[0].sequence, 1);
  assert.equal(report.candidates[0].valid, true);
  assert.equal(report.candidates[0].size, before.length);
  assert.equal(report.candidates[0].mode, 0o600);
  assert.deepEqual(fs.readFileSync(temporary), before);
  assert.equal(fs.existsSync(state.quarantineDirectory), false);

  const inspection = inspectRecoveryJournals({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    config: gateContext(state).config
  });
  assert.equal(inspection.orphanTemps.present, true);
  assert.equal(inspection.orphanTemps.recoverable, true);
  assert.equal(inspection.orphanTemps.candidates[0].name, path.basename(temporary));
  assert.equal(inspection.status, 'restore-orphan-temp-recovery-required');
  assert.deepEqual(fs.readFileSync(temporary), before);
});

test('explicit orphan recovery quarantines the temp with a receipt and unblocks startup', t => {
  const state = setup(t);
  const content = '{"partial":true}\n';
  const temporary = writeOrphan(state, { content });
  const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state, {
    confirmation: 'WRONG-TOKEN'
  })), { code: 'BACKUP_RESTORE_ORPHAN_CONFIRMATION_INVALID' });
  assert.equal(fs.existsSync(temporary), true);
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state, { reason: ' ' })),
    { code: 'BACKUP_RESTORE_ORPHAN_REASON_INVALID' });
  assert.equal(fs.existsSync(temporary), true);

  const result = orphanApi().recoverOrphanRestoreTemp(recoveryContext(state));
  assert.equal(result.ok, true);
  assert.equal(result.recoveredOrphanTemp, true);
  assert.equal(result.restoreId, RESTORE_ID);
  assert.equal(result.sha256, expectedHash);
  assert.equal(result.size, Buffer.byteLength(content));
  assert.equal(path.dirname(result.quarantinedPath), state.quarantineDirectory);
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(fs.existsSync(state.quarantineDirectory), true);
  assert.equal(fs.statSync(state.quarantineDirectory).mode & 0o7777, 0o700);
  assert.deepEqual(fs.readFileSync(result.quarantinedPath), Buffer.from(content));
  assert.equal(fs.statSync(result.quarantinedPath).mode & 0o7777, 0o600);
  const receipt = JSON.parse(fs.readFileSync(result.receiptPath, 'utf8'));
  assert.equal(receipt.version, 1);
  assert.equal(receipt.kind, 'orient-restore-orphan-temp-quarantine');
  assert.equal(receipt.restoreId, RESTORE_ID);
  assert.equal(receipt.originalName, path.basename(temporary));
  assert.equal(receipt.originalPath, temporary);
  assert.equal(receipt.quarantinedPath, result.quarantinedPath);
  assert.equal(receipt.size, Buffer.byteLength(content));
  assert.equal(receipt.sha256, expectedHash);
  assert.equal(receipt.reason, 'quarantine orphan journal temp after a documented crash');
  assert.equal(Number.isFinite(Date.parse(receipt.recoveredAt)), true);
  assert.equal(fs.statSync(result.receiptPath).mode & 0o7777, 0o600);

  assert.doesNotThrow(() => runStartupRecoveryGate(gateContext(state)));
  const inspection = inspectRecoveryJournals({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    config: gateContext(state).config
  });
  assert.equal(inspection.orphanTemps.present, false);
  assert.equal(inspection.orphanTemps.recoverable, false);
  assert.equal(inspection.status, 'clear');
  assert.equal(fs.existsSync(result.quarantinedPath), true);

  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_MISSING' });
  assert.equal(fs.existsSync(result.quarantinedPath), true);
});

test('orphan recovery refuses active journals, staging directories, and target temporaries', t => {
  const activeRestore = setup(t);
  const activeRestoreTemp = writeOrphan(activeRestore);
  fs.writeFileSync(activeRestore.restoreJournal, '{}', { mode: 0o600 });
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(activeRestore)),
    { code: 'BACKUP_RESTORE_ORPHAN_ACTIVE_JOURNAL' });
  assert.equal(fs.existsSync(activeRestoreTemp), true);
  assert.equal(fs.existsSync(activeRestore.quarantineDirectory), false);

  const activeMemory = setup(t);
  const activeMemoryTemp = writeOrphan(activeMemory);
  fs.writeFileSync(activeMemory.memoryJournal, '{}', { mode: 0o600 });
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(activeMemory)),
    { code: 'BACKUP_RESTORE_ORPHAN_ACTIVE_JOURNAL' });
  assert.equal(fs.existsSync(activeMemoryTemp), true);
  assert.equal(fs.existsSync(activeMemory.quarantineDirectory), false);

  const staging = setup(t);
  const stagingTemp = writeOrphan(staging);
  const stageDirectory = path.join(staging.agentDataDirectory, '.orient-restore', RESTORE_ID);
  fs.mkdirSync(stageDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(stageDirectory, 0o700);
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(staging)),
    { code: 'BACKUP_RESTORE_ORPHAN_STAGING_PRESENT' });
  assert.equal(fs.existsSync(stagingTemp), true);
  assert.equal(fs.existsSync(staging.quarantineDirectory), false);

  for (const directoryKey of ['dataRoot', 'agentDataDirectory', 'ownerDataRoot']) {
    const targetTemp = setup(t);
    const targetOrphan = writeOrphan(targetTemp);
    const targetTempPath = path.join(targetTemp[directoryKey],
      '.orient-restore.' + RESTORE_ID + '.memory.1.tmp');
    fs.writeFileSync(targetTempPath, 'target temporary', { mode: 0o600 });
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(targetTemp)),
      { code: 'BACKUP_RESTORE_ORPHAN_TARGET_TEMP_PRESENT' });
    assert.equal(fs.existsSync(targetOrphan), true);
    assert.equal(fs.existsSync(targetTempPath), true);
    assert.equal(fs.existsSync(targetTemp.quarantineDirectory), false);
  }
});

test('orphan recovery rejects missing, multiple, unexpected, and non-initial candidates', t => {
  const missing = setup(t);
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(missing)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_MISSING' });

  const multiple = setup(t);
  const first = writeOrphan(multiple);
  const second = writeOrphan(multiple, { name: orphanName(SECOND_ID), content: '{"second":true}' });
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(multiple)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_AMBIGUOUS' });
  assert.equal(fs.existsSync(first), true);
  assert.equal(fs.existsSync(second), true);
  assert.equal(fs.existsSync(multiple.quarantineDirectory), false);

  for (const [name, content] of [
    ['.restore-journal.untrusted.tmp', 'untrusted'],
    ['.restore-journal.' + RESTORE_ID + '.2.tmp', 'later sequence'],
    ['.restore-journal.' + RESTORE_ID + '.tmp', 'missing sequence'],
    ['.restore-journal.' + RESTORE_ID + '.1.tmp.extra', 'extra suffix']
  ]) {
    const state = setup(t);
    const filePath = writeOrphan(state, { name, content });
    const before = fs.readFileSync(filePath);
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)),
      { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' }, name);
    assert.deepEqual(fs.readFileSync(filePath), before);
    assert.equal(fs.existsSync(state.quarantineDirectory), false);
  }

  const validWithUnexpected = setup(t);
  const candidate = writeOrphan(validWithUnexpected);
  const unexpected = writeOrphan(validWithUnexpected,
    { name: '.restore-journal.' + SECOND_ID + '.2.tmp', content: 'later' });
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(validWithUnexpected)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' });
  assert.equal(fs.existsSync(candidate), true);
  assert.equal(fs.existsSync(unexpected), true);
});

test('orphan recovery fails closed on symlinks, hard links, unsafe modes, and oversized temps', t => {
  const symlinkState = setup(t);
  const realTarget = path.join(symlinkState.root, 'real-file');
  fs.writeFileSync(realTarget, 'real target content', { mode: 0o600 });
  const symlinkPath = path.join(symlinkState.agentDataDirectory, orphanName());
  fs.symlinkSync(realTarget, symlinkPath);
  const symlinkReport = orphanApi().inspectOrphanRestoreTemps(symlinkState.agentDataDirectory);
  assert.equal(symlinkReport.recoverable, false);
  assert.equal(symlinkReport.candidates[0].valid, false);
  assert.equal(symlinkReport.candidates[0].errorCode, 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE');
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(symlinkState)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' });
  assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(realTarget, 'utf8'), 'real target content');

  const hardlinkState = setup(t);
  const hardlinkPath = writeOrphan(hardlinkState);
  fs.linkSync(hardlinkPath, hardlinkPath + '.link');
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(hardlinkState)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' });
  assert.equal(fs.existsSync(hardlinkPath), true);

  const modeState = setup(t);
  const modePath = writeOrphan(modeState, { mode: 0o644 });
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(modeState)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' });
  assert.equal(fs.statSync(modePath).mode & 0o7777, 0o644);

  const oversizedState = setup(t);
  const oversizedPath = writeOrphan(oversizedState);
  const descriptor = fs.openSync(oversizedPath, 'w');
  try { fs.ftruncateSync(descriptor, 1024 * 1024 + 1); } finally { fs.closeSync(descriptor); }
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(oversizedState)),
    { code: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE' });
  assert.equal(fs.existsSync(oversizedPath), true);
});

test('SQLite startup gate preserves unowned orphan temps and passes after explicit quarantine', t => {
  const state = setup(t);
  const temporary = writeOrphan(state);
  assert.throws(() => runStartupRecoveryGate(gateContext(state, 'sqlite')),
    { code: 'BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED' });
  assert.equal(fs.existsSync(temporary), true);
  const result = orphanApi().recoverOrphanRestoreTemp(recoveryContext(state, {
    storageEngine: 'sqlite',
    databaseFile: path.join(state.agentDataDirectory, 'orient.db')
  }));
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(temporary), false);
  assert.doesNotThrow(() => runStartupRecoveryGate(gateContext(state, 'sqlite')));
});

for (const targetDirectory of ['dataRoot', 'agentDataDirectory', 'ownerDataRoot']) {
  test('orphan recovery refuses ENOENT from an existing target directory scan: ' + targetDirectory, t => {
    const state = setup(t);
    const orphan = writeOrphan(state);
    const targetTemp = path.join(state[targetDirectory], '.orient-restore.' + RESTORE_ID + '.guard.tmp');
    fs.writeFileSync(targetTemp, 'preserve existing target evidence', { mode: 0o600 });
    const originalBytes = fs.readFileSync(orphan);
    const targetBytes = fs.readFileSync(targetTemp);
    // Establish the target temp guard is active before injecting a scan fault.
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)),
      { code: 'BACKUP_RESTORE_ORPHAN_TARGET_TEMP_PRESENT' });
    const realRead = fs.readdirSync;
    let observed = 0;
    let injected = 0;
    let caught;
    // Agent directory is scanned by initial inspection before the target guard.
    // Inject only the later scan, preserving the initial successful inspection.
    fs.readdirSync = function(directory, ...args) {
      if (directory === state[targetDirectory]) {
        observed += 1;
        if (observed === (targetDirectory === 'agentDataDirectory' ? 2 : 1)) {
          injected += 1;
          throw Object.assign(new Error('synthetic existing target directory scan failure'), { code: 'ENOENT' });
        }
      }
      return realRead.call(this, directory, ...args);
    };
    try { orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)); }
    catch (error) { caught = error; }
    finally { fs.readdirSync = realRead; }
    assert.equal(injected, 1);
    assert.equal(fs.existsSync(orphan), true, 'original orphan must remain unmodified');
    assert.deepEqual(fs.readFileSync(orphan), originalBytes);
    assert.deepEqual(fs.readFileSync(targetTemp), targetBytes);
    assert.equal(fs.existsSync(state.quarantineDirectory), false, 'no quarantine or receipt may be created');
    assert.equal(caught?.code, 'ENOENT');
  });
}

test('orphan recovery preserves data on non-ENOENT target scan failure', t => {
  const state = setup(t);
  const orphan = writeOrphan(state);
  const before = fs.readFileSync(orphan);
  const realRead = fs.readdirSync;
  let injected = 0;
  fs.readdirSync = function(directory, ...args) {
    if (directory === state.ownerDataRoot) {
      injected += 1;
      throw Object.assign(new Error('synthetic permission failure'), { code: 'EACCES' });
    }
    return realRead.call(this, directory, ...args);
  };
  try { assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)), { code: 'EACCES' }); }
  finally { fs.readdirSync = realRead; }
  assert.equal(injected, 1);
  assert.deepEqual(fs.readFileSync(orphan), before);
  assert.equal(fs.existsSync(state.quarantineDirectory), false);
});

test('valid symlink parent with absent agent directory preserves the current fail-closed policy', t => {
  const state = setup(t);
  fs.rmdirSync(state.agentDataDirectory);
  const realData = path.join(state.root, 'real-data');
  fs.renameSync(state.dataRoot, realData);
  fs.symlinkSync(realData, state.dataRoot, 'dir');
  assert.throws(() => runStartupRecoveryGate(gateContext(state, 'json')), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
  assert.throws(() => runStartupRecoveryGate(gateContext(state, 'sqlite')), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
  assert.throws(() => inspectRecoveryJournals(gateContext(state)), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
  assert.equal(fs.existsSync(state.agentDataDirectory), false);
  fs.mkdirSync(path.join(realData, 'agent'));
  const orphan = writeOrphan(state);
  const before = fs.readFileSync(orphan);
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state)), { code: 'BACKUP_SOURCE_UNSAFE' });
  assert.deepEqual(fs.readFileSync(orphan), before);
  assert.equal(fs.existsSync(state.quarantineDirectory), false);
});

// Inspect the file reached by the open descriptor, not a path checked separately.
function readPrivateFile(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.mode & 0o7777, 0o600);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

test('PostgreSQL orphan quarantine preserves receipt and data and clears only the local startup blocker', t => {
  const state = setup(t);
  const temporary = writeOrphan(state, { content: '{"partial":true}\n' });
  const bytes = fs.readFileSync(temporary);
  fs.writeFileSync(state.dataFile, 'synthetic untouched memory', { mode: 0o600 });
  const owner = path.join(state.ownerDataRoot, 'owner.json');
  fs.writeFileSync(owner, 'synthetic untouched owner', { mode: 0o600 });
  assert.throws(() => runStartupRecoveryGate(gateContext(state, 'postgres')),
    { code: 'BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED', message: /Stop ORIENT.*restore inspect.*recover-orphan-temp.*without changing persistence/s });
  assert.equal(inspectRecoveryJournals(gateContext(state, 'postgres')).status,
    'restore-orphan-temp-recovery-required');
  const context = recoveryContext(state, { storageEngine: 'postgres' });
  for (const [changes, code] of [
    [{ confirmation: 'WRONG' }, 'BACKUP_RESTORE_ORPHAN_CONFIRMATION_INVALID'],
    [{ reason: ' ' }, 'BACKUP_RESTORE_ORPHAN_REASON_INVALID'],
    [{ storageEngine: 'unknown' }, 'BACKUP_STORAGE_ENGINE_UNSUPPORTED']
  ]) {
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp({ ...context, ...changes }), { code });
    assert.deepEqual(fs.readFileSync(temporary), bytes);
    assert.equal(fs.existsSync(state.quarantineDirectory), false);
  }
  const result = orphanApi().recoverOrphanRestoreTemp(context);
  const receiptFile = readPrivateFile(result.receiptPath);
  const receipt = JSON.parse(receiptFile.toString('utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.restoreId, RESTORE_ID);
  assert.equal(result.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(receipt.sha256, result.sha256);
  assert.equal(receipt.reason, context.reason);
  assert.equal(receipt.restoreId, RESTORE_ID);
  assert.equal(receipt.originalPath, temporary);
  assert.equal(receipt.quarantinedPath, result.quarantinedPath);
  // readPrivateFile asserts the mode on the same descriptor as the bytes.
  assert.equal(fs.statSync(state.quarantineDirectory).mode & 0o7777, 0o700);
  assert.deepEqual(readPrivateFile(result.quarantinedPath), bytes);
  assert.equal(fs.existsSync(temporary), false);
  assert.deepEqual(runStartupRecoveryGate(gateContext(state, 'postgres')), { recovered: false, journal: null });
  assert.equal(inspectRecoveryJournals(gateContext(state, 'postgres')).status, 'clear');
  assert.equal(fs.readFileSync(state.dataFile, 'utf8'), 'synthetic untouched memory');
  assert.equal(fs.readFileSync(owner, 'utf8'), 'synthetic untouched owner');
  assert.throws(() => orphanApi().recoverOrphanRestoreTemp(context), { code: 'BACKUP_RESTORE_ORPHAN_TEMP_MISSING' });
  assert.deepEqual(readPrivateFile(result.quarantinedPath), bytes);
});

for (const [name, makeBlocker, code] of [
  ['active restore', s => fs.writeFileSync(s.restoreJournal, '{}', { mode: 0o600 }), 'BACKUP_RESTORE_ORPHAN_ACTIVE_JOURNAL'],
  ['active memory', s => fs.writeFileSync(s.memoryJournal, '{}', { mode: 0o600 }), 'BACKUP_RESTORE_ORPHAN_ACTIVE_JOURNAL'],
  ['staging', s => fs.mkdirSync(path.join(s.agentDataDirectory, '.orient-restore', RESTORE_ID), { recursive: true, mode: 0o700 }), 'BACKUP_RESTORE_ORPHAN_STAGING_PRESENT'],
  ...['dataRoot', 'agentDataDirectory', 'ownerDataRoot'].map(key => [
    'target ' + key,
    s => fs.writeFileSync(path.join(s[key], '.orient-restore.' + RESTORE_ID + '.guard.tmp'), 'preserve', { mode: 0o600 }),
    'BACKUP_RESTORE_ORPHAN_TARGET_TEMP_PRESENT'
  ]),
  ['additional candidate', s => writeOrphan(s, { name: orphanName(SECOND_ID) }), 'BACKUP_RESTORE_ORPHAN_TEMP_AMBIGUOUS'],
  ['symbolic candidate', s => fs.symlinkSync(s.dataFile, path.join(s.agentDataDirectory, orphanName(SECOND_ID))), 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE']
]) {
  test('PostgreSQL orphan quarantine refuses ' + name + ' without modifying original', t => {
    const state = setup(t);
    const temporary = writeOrphan(state);
    const bytes = fs.readFileSync(temporary);
    makeBlocker(state);
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state, { storageEngine: 'postgres' })), { code });
    assert.deepEqual(fs.readFileSync(temporary), bytes);
    assert.equal(fs.existsSync(state.quarantineDirectory), false);
  });
}

test('PostgreSQL orphan quarantine refuses an existing directory scan ENOENT without mutation', t => {
  const state = setup(t);
  const temporary = writeOrphan(state);
  const before = fs.readFileSync(temporary);
  const read = fs.readdirSync;
  let injected = 0;
  fs.readdirSync = function (directory, ...args) {
    if (directory === state.ownerDataRoot) {
      injected++;
      throw Object.assign(new Error('synthetic existing directory scan failure'), { code: 'ENOENT' });
    }
    return read.call(this, directory, ...args);
  };
  try {
    assert.throws(() => orphanApi().recoverOrphanRestoreTemp(recoveryContext(state, { storageEngine: 'postgres' })), { code: 'ENOENT' });
  } finally { fs.readdirSync = read; }
  assert.equal(injected, 1);
  assert.deepEqual(fs.readFileSync(temporary), before);
  assert.equal(fs.existsSync(state.quarantineDirectory), false);
});
