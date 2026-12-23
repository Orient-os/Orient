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
