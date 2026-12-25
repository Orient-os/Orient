'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const repoRoot = path.resolve(__dirname, '../../../../');
const { spawnSync } = require('node:child_process');
const { runStartupRecoveryGate } = require('../../../../src/infrastructure/backup/startup-recovery-gate');
const crypto = require('node:crypto');
const { makeArchive } = require('../../../../src/infrastructure/backup/data-export-service');
const OwnerIdentityService = require('../../../../src/core/security/owner-identity-service');
const { OwnerWorkProfileStore } = require('../../../../src/infrastructure/persistence/owner-work-profile-store');
const { OwnerChatConversationStore } = require('../../../../src/infrastructure/persistence/owner-chat-conversation-store');
const {
  parseArchive, inspectRestoreTargets, DEFAULT_PROFILE, DEFAULT_CHAT,
  restoreArchive, recoverRestoreJournal, withChecksum, canonicalStringify, validateJournal, cleanupJournalTemps
} = require('../../../../src/infrastructure/backup/data-restore-service');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-restore-validation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const dataRoot = path.join(repoRoot, 'data');
  const agentDataDirectory = path.join(dataRoot, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  const output = path.join(root, 'outside');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(dataRoot, 'memories.json'), JSON.stringify([
    { id: 'm1', tenantId: 'tenant-a', scope: 'personal', text: 'source memory' }
  ]) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(agentDataDirectory, 'memory-audit.json'), JSON.stringify([
    { id: 'a1', tenantId: 'tenant-a', scope: 'personal', action: 'memory.created' }
  ]) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(ownerDataRoot, 'owner-work-profile.json'), JSON.stringify({
    version: 1, mode: 'plan-only', workingPreferences: 'source profile', updatedAt: null
  }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(ownerDataRoot, 'owner-chat-conversation.json'), JSON.stringify({
    version: 1, messages: [{
      id: 'message-1', role: 'user', content: 'source conversation',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: null
    }]
  }) + '\n', { mode: 0o600 });
  const archivePath = path.join(output, 'source.orient');
  makeArchive({
    repoRoot, ownerDataRoot, tenantId: 'tenant-a', appVersion: 'test',
    destination: archivePath
  });
  return {
    root, repoRoot, dataRoot, agentDataDirectory, ownerDataRoot, archivePath,
    dataFile: path.join(dataRoot, 'memories.json')
  };
}

test('rejects unknown fields in owner profile and chat payload schemas', () => {
  assert.throws(() => require('../../../../src/infrastructure/backup/data-restore-service')
    .validateProfile(Buffer.from(JSON.stringify({
      version: 1, mode: 'standard', workingPreferences: '', updatedAt: null,
      unexpectedOwnerField: 'must not be imported'
    }))), { code: 'BACKUP_SOURCE_INVALID' });
  assert.throws(() => require('../../../../src/infrastructure/backup/data-restore-service')
    .validateChat(Buffer.from(JSON.stringify({
      version: 1, messages: [{
        id: 'm1', role: 'user', content: 'hello',
        createdAt: '2026-11-29T10:00:00.000Z', taskId: null,
        unexpectedMessageField: true
      }]
    }))), { code: 'BACKUP_SOURCE_INVALID' });
});

test('accepts a valid four-payload personal archive and verifies payload integrity', t => {
  const state = fixture(t);
  const parsed = parseArchive(state.archivePath, 'tenant-a');
  assert.equal(parsed.manifest.entries.length, 4);
  assert.equal(parsed.payloads.size, 4);
  assert.match(parsed.archiveSha256, /^[a-f0-9]{64}$/);
});

test('rejects an archive for a different default tenant', t => {
  const state = fixture(t);
  assert.throws(() => parseArchive(state.archivePath, 'tenant-b'), {
    code: 'BACKUP_MANIFEST_INVALID'
  });
});

test('rejects archive bytes changed after export', t => {
  const state = fixture(t);
  const bytes = fs.readFileSync(state.archivePath);
  bytes[bytes.length - 33] ^= 0x01;
  const altered = path.join(state.root, 'outside', 'altered.orient');
  fs.writeFileSync(altered, bytes, { mode: 0o600 });
  assert.throws(() => parseArchive(altered, 'tenant-a'), {
    code: 'BACKUP_ARCHIVE_CHECKSUM_MISMATCH'
  });
});

test('accepts only the fully absent memory/audit pair and default owner records', t => {
  const state = fixture(t);
  fs.rmSync(path.join(state.dataRoot, 'memories.json'));
  fs.rmSync(path.join(state.agentDataDirectory, 'memory-audit.json'));
  fs.writeFileSync(path.join(state.ownerDataRoot, 'owner-work-profile.json'),
    JSON.stringify(DEFAULT_PROFILE) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(state.ownerDataRoot, 'owner-chat-conversation.json'),
    JSON.stringify(DEFAULT_CHAT) + '\n', { mode: 0o600 });
  const result = inspectRestoreTargets({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    dataFile: state.dataFile, agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a'
  });
  assert.equal(result.snapshots.memory, null);
  assert.equal(result.snapshots.audit, null);
  assert.ok(result.snapshots.profile);
  assert.ok(result.snapshots.chat);
});

test('rejects a one-sided memory/audit destination without changing either file', t => {
  const state = fixture(t);
  fs.writeFileSync(state.dataFile, '[]\n', { mode: 0o600 });
  const auditPath = path.join(state.agentDataDirectory, 'memory-audit.json');
  const beforeMemory = fs.readFileSync(state.dataFile);
  assert.throws(() => inspectRestoreTargets({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    dataFile: state.dataFile, agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a'
  }), { code: 'BACKUP_TARGET_NOT_EMPTY' });
  assert.deepEqual(fs.readFileSync(state.dataFile), beforeMemory);
  assert.equal(fs.existsSync(auditPath), true);
});

test('rejects non-empty or out-of-scope destination memory records', t => {
  const state = fixture(t);
  const memoryPath = state.dataFile;
  const auditPath = path.join(state.agentDataDirectory, 'memory-audit.json');
  fs.writeFileSync(memoryPath, JSON.stringify([
    { id: 'foreign', tenantId: 'tenant-b', scope: 'personal' }
  ]) + '\n', { mode: 0o600 });
  fs.writeFileSync(auditPath, '[]\n', { mode: 0o600 });
  assert.throws(() => inspectRestoreTargets({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    dataFile: memoryPath, agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a'
  }), { code: 'BACKUP_SCOPE_MISMATCH' });
});

test('rejects a customized owner profile or chat destination', t => {
  const state = fixture(t);
  fs.writeFileSync(path.join(state.ownerDataRoot, 'owner-work-profile.json'),
    JSON.stringify({ version: 1, mode: 'plan-only', workingPreferences: 'existing', updatedAt: null }));
  assert.throws(() => inspectRestoreTargets({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    dataFile: state.dataFile, agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a'
  }), { code: 'BACKUP_TARGET_NOT_EMPTY' });
});



function createApplyingRecoveryFixture(t, mode = 'before-exists', index = 'one') {
  const source = fixture(t);
  const target = targetFixture(source, 'rollback-' + mode + '-' + index);
  const parsed = parseArchive(source.archivePath, 'tenant-a');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const stageDir = path.join(target.agentDataDirectory, '.orient-restore', restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const names = { memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json' };
  const ids = { memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1' };
  const targetPaths = { memory: target.dataFile,
    audit: path.join(target.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(target.ownerDataRoot, 'owner-chat-conversation.json') };
  const before = { memory: Buffer.from('[]\n'), audit: Buffer.from('[]\n'),
    profile: Buffer.from(JSON.stringify(DEFAULT_PROFILE) + '\n'),
    chat: Buffer.from(JSON.stringify(DEFAULT_CHAT) + '\n') };
  const exists = mode === 'before-absent'
    ? { memory: false, audit: false, profile: false, chat: false }
    : mode === 'mixed'
      ? { memory: true, audit: true, profile: false, chat: true }
      : { memory: true, audit: true, profile: true, chat: true };
  const targets = Object.keys(targetPaths).map(key => {
    const payload = parsed.payloads.get(names[key]);
    const entry = parsed.manifest.entries.find(item => item.name === names[key]);
    const beforeFile = exists[key] ? 'before.' + key + '.' + restoreId + '.tmp' : null;
    const payloadFile = 'payload.' + ids[key] + '.' + restoreId + '.tmp';
    fs.writeFileSync(path.join(stageDir, payloadFile), payload, { mode: 0o600 });
    if (exists[key]) {
      fs.writeFileSync(path.join(stageDir, beforeFile), before[key], { mode: 0o600 });
    }
    if (key === 'memory') {
      fs.writeFileSync(targetPaths[key], payload, { mode: 0o600 });
    } else if (exists[key]) {
      fs.writeFileSync(targetPaths[key], before[key], { mode: 0o600 });
    }
    return {
      key, path: targetPaths[key], existed: exists[key],
      beforeFile, beforeSize: exists[key] ? before[key].length : null,
      beforeSha256: exists[key] ? crypto.createHash('sha256').update(before[key]).digest('hex') : null,
      payloadFile, payloadSize: entry.size, payloadSha256: entry.sha256
    };
  });
  const progress = [
    { key: 'memory', status: 'APPLIED', startedSequence: 1, appliedSequence: 2 },
    { key: 'audit', status: 'PENDING', startedSequence: null, appliedSequence: null },
    { key: 'profile', status: 'PENDING', startedSequence: null, appliedSequence: null },
    { key: 'chat', status: 'PENDING', startedSequence: null, appliedSequence: null }
  ];
  const journal = withChecksum({
    version: 2, restoreId, state: 'APPLYING', sequence: 3,
    createdAt: '2026-11-29T10:00:00.000Z',
    archiveSha256: parsed.archiveSha256, tenantId: 'tenant-a', targets, progress
  });
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
  return {
    ...target, root: source.root, restoreId, stageDir, targetPaths, before, exists
  };
}

function targetFixture(state, directoryName = 'target-repo') {
  const repoRoot = path.join(state.root, directoryName);
  const dataRoot = path.join(repoRoot, 'data');
  const agentDataDirectory = path.join(dataRoot, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  const salt = Buffer.alloc(16, 7);
  const password = 'CurrentOwnerPassword123!';
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex') + ':' + salt.toString('hex');
  const identityState = {
    version: 1, username: 'Admin', email: 'owner@example.test',
    passwordHash, mustChangePassword: false, sessions: [], loginFailures: []
  };
  const identityPath = path.join(ownerDataRoot, 'owner.json');
  fs.writeFileSync(identityPath, JSON.stringify(identityState) + '\n', { mode: 0o600 });
  return {
    repoRoot, dataRoot, agentDataDirectory, ownerDataRoot,
    dataFile: path.join(dataRoot, 'memories.json'),
    identityPath, password, identityBytes: fs.readFileSync(identityPath)
  };
}

test('preflight leaves absent target defaults absent and rejects malformed UTF-8 payload data', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const inspected = inspectRestoreTargets({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  });
  assert.deepEqual(inspected.snapshots, {
    memory: null, audit: null, profile: null, chat: null
  });
  for (const file of [
    target.dataFile,
    path.join(target.agentDataDirectory, 'memory-audit.json'),
    path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    path.join(target.ownerDataRoot, 'owner-chat-conversation.json')
  ]) assert.equal(fs.existsSync(file), false);

  const malformed = Buffer.concat([
    Buffer.from('{"version":1,"mode":"standard","workingPreferences":"'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('","updatedAt":null}')
  ]);
  assert.throws(() => require('../../../../src/infrastructure/backup/data-restore-service')
    .validateProfile(malformed), { code: 'BACKUP_SOURCE_INVALID' });
});

test('applies all four payloads with a durable receipt and leaves owner identity unchanged', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const result = restoreArchive({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a',
    archivePath: source.archivePath,
    password: target.password
  });
  assert.equal(result.ok, true);
  assert.equal(result.restoredTargets, 4);
  assert.equal(fs.existsSync(result.receiptPath), true);
  assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);
  const restoredMemories = JSON.parse(fs.readFileSync(target.dataFile, 'utf8'));
  const restoredAudit = JSON.parse(fs.readFileSync(path.join(target.agentDataDirectory, 'memory-audit.json'), 'utf8'));
  const restoredProfile = JSON.parse(fs.readFileSync(path.join(target.ownerDataRoot, 'owner-work-profile.json'), 'utf8'));
  const restoredChat = JSON.parse(fs.readFileSync(path.join(target.ownerDataRoot, 'owner-chat-conversation.json'), 'utf8'));
  assert.equal(restoredMemories[0].tenantId, 'tenant-a');
  assert.equal(restoredAudit[0].scope, 'personal');
  assert.equal(restoredProfile.mode, 'plan-only');
  assert.equal(restoredChat.messages[0].id, 'message-1');
  assert.deepEqual(fs.readdirSync(path.dirname(result.receiptPath)), ['final-journal.json']);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
});

test('version 2 journals persist ordered per-file progress while version 1 remains progress-free', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  restoreArchive({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a', archivePath: source.archivePath, password: target.password
  });
  const receiptPath = fs.readdirSync(path.join(target.agentDataDirectory, '.orient-restore'))
    .map(name => path.join(target.agentDataDirectory, '.orient-restore', name, 'final-journal.json'))
    .find(file => fs.existsSync(file));
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const context = {
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  };
  assert.equal(receipt.version, 2);
  assert.deepEqual(receipt.progress.map(item => item.key), ['memory', 'audit', 'profile', 'chat']);
  assert.ok(receipt.progress.every(item => item.status === 'APPLIED'));
  const transitions = receipt.progress.flatMap(item => [item.startedSequence, item.appliedSequence]);
  assert.ok(transitions.every((value, index) => index === 0 || value > transitions[index - 1]));
  assert.ok(receipt.sequence >= transitions[transitions.length - 1]);
  assert.doesNotThrow(() => validateJournal(receipt, context));

  const legacy = { ...receipt, version: 1 };
  delete legacy.progress;
  assert.doesNotThrow(() => validateJournal(withChecksum(legacy), context));
  assert.throws(() => validateJournal(withChecksum({ ...legacy, progress: [] }), context),
    { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });

  const incomplete = { ...receipt, progress: receipt.progress.slice(0, 3) };
  assert.throws(() => validateJournal(withChecksum(incomplete), context),
    { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
  const invalidSequence = JSON.parse(JSON.stringify(receipt));
  invalidSequence.progress[0].appliedSequence = invalidSequence.progress[0].startedSequence;
  assert.throws(() => validateJournal(withChecksum(invalidSequence), context),
    { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
  const tooLowSequence = { ...receipt, sequence: transitions[transitions.length - 1] - 1 };
  assert.throws(() => validateJournal(withChecksum(tooLowSequence), context),
    { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
  const impossibleOrder = JSON.parse(JSON.stringify(receipt));
  impossibleOrder.progress[0].status = 'STARTED';
  impossibleOrder.progress[0].appliedSequence = null;
  assert.throws(() => validateJournal(withChecksum(impossibleOrder), context),
    { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
});

test('v2 recovery fails closed when durable progress disagrees with a target hash', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  restoreArchive({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a', archivePath: source.archivePath, password: target.password
  });
  const stageRoot = path.join(target.agentDataDirectory, '.orient-restore');
  const restoreDirectory = fs.readdirSync(stageRoot)[0];
  const receiptPath = path.join(stageRoot, restoreDirectory, 'final-journal.json');
  const journal = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  fs.unlinkSync(receiptPath);
  journal.state = 'APPLYING';
  const activeJournal = withChecksum(journal);
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(activeJournal), { mode: 0o600 });
  fs.writeFileSync(target.dataFile, 'external third state\n', { mode: 0o600 });
  const context = {
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  };
  assert.throws(() => recoverRestoreJournal(context),
    { code: 'BACKUP_RESTORE_PROGRESS_STATE_MISMATCH' });
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), true);
  assert.equal(fs.readFileSync(target.dataFile, 'utf8'), 'external third state\n');
});

test('rejects an incorrect owner password before creating staging or changing identity', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  assert.throws(() => restoreArchive({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a',
    archivePath: source.archivePath,
    password: 'IncorrectOwnerPassword!'
  }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.equal(fs.existsSync(target.dataFile), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, '.orient-restore')), false);
});

test('rejects an owner who has not completed mandatory password rotation before staging', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const state = JSON.parse(fs.readFileSync(target.identityPath, 'utf8'));
  state.mustChangePassword = true;
  fs.writeFileSync(target.identityPath, JSON.stringify(state) + '\n', { mode: 0o600 });
  assert.throws(() => restoreArchive({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a',
    archivePath: source.archivePath,
    password: target.password
  }), { code: 'BACKUP_OWNER_PASSWORD_CHANGE_REQUIRED' });
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.equal(fs.existsSync(target.dataFile), false);
});

test('startup recovery rolls back an APPLYING restore idempotently and preserves a final receipt', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const parsed = parseArchive(source.archivePath, 'tenant-a');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const stageRoot = path.join(target.agentDataDirectory, '.orient-restore');
  const stageDir = path.join(stageRoot, restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const names = {
    memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json'
  };
  const sourceIds = {
    memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1'
  };
  const paths = {
    memory: target.dataFile,
    audit: path.join(target.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(target.ownerDataRoot, 'owner-chat-conversation.json')
  };
  const targets = ['memory', 'audit', 'profile', 'chat'].map(key => {
    const payload = parsed.payloads.get(names[key]);
    const entry = parsed.manifest.entries.find(item => item.name === names[key]);
    const payloadFile = 'payload.' + sourceIds[key] + '.' + restoreId + '.tmp';
    fs.writeFileSync(path.join(stageDir, payloadFile), payload, { mode: 0o600 });
    return {
      key, path: paths[key], existed: false,
      beforeFile: null, beforeSize: null, beforeSha256: null,
      payloadFile, payloadSize: entry.size, payloadSha256: entry.sha256
    };
  });
  // Simulate a process death after the first live target was atomically replaced.
  fs.mkdirSync(path.dirname(target.dataFile), { recursive: true });
  fs.writeFileSync(target.dataFile, parsed.payloads.get('memories.json'), { mode: 0o600 });
  const journal = withChecksum({
    version: 1, restoreId, state: 'APPLYING', sequence: 3,
    createdAt: '2026-11-29T10:00:00.000Z',
    archiveSha256: parsed.archiveSha256, tenantId: 'tenant-a', targets
  });
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
  const context = {
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  };
  const recovered = recoverRestoreJournal(context);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.action, 'rolled-back-incomplete-restore');
  assert.equal(fs.existsSync(target.dataFile), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.equal(fs.existsSync(path.join(stageDir, 'final-journal.json')), true);
  // Re-running recovery after the active journal was finalized is a no-op at the startup gate.
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
});


test('real owner bootstrap, first login, and password rotation precede restore without changing identity', async t => {
  const source = fixture(t);
  const target = targetFixture(source);
  fs.rmSync(target.identityPath);
  const bootstrapPassword = 'BootstrapOwnerPassword123!';
  const currentPassword = 'RotatedOwnerPassword456!';
  const identity = new OwnerIdentityService({
    stateFile: target.identityPath,
    bootstrapPassword,
    ownerEmail: 'owner@example.test'
  });
  assert.equal(identity.state.mustChangePassword, true);
  assert.equal(identity.consumeBootstrapPassword(), bootstrapPassword);
  const login = await identity.login({
    username: 'Admin',
    password: bootstrapPassword,
    sourceIp: '127.0.0.1'
  });
  assert.equal(login.ok, true);
  assert.equal(login.passwordChangeRequired, true);
  const changed = await identity.changePassword({
    token: login.token,
    password: currentPassword,
    confirmPassword: currentPassword
  });
  assert.equal(changed.ok, true);
  assert.equal(identity.state.mustChangePassword, false);
  const profilePath = path.join(target.ownerDataRoot, 'owner-work-profile.json');
  const chatPath = path.join(target.ownerDataRoot, 'owner-chat-conversation.json');
  const profile = await new OwnerWorkProfileStore({ filePath: profilePath }).get();
  const chat = await new OwnerChatConversationStore({ filePath: chatPath }).list();
  assert.deepEqual(profile, DEFAULT_PROFILE);
  assert.deepEqual(chat, []);
  assert.equal(fs.existsSync(profilePath), false);
  assert.equal(fs.existsSync(chatPath), false);
  const identityBeforeRestore = fs.readFileSync(target.identityPath);

  const restored = restoreArchive({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a',
    archivePath: source.archivePath,
    password: currentPassword
  });
  assert.equal(restored.ok, true);
  assert.deepEqual(fs.readFileSync(target.identityPath), identityBeforeRestore);
  const reopened = new OwnerIdentityService({
    stateFile: target.identityPath,
    ownerEmail: 'owner@example.test'
  });
  assert.equal(reopened.state.mustChangePassword, false);
  assert.equal(reopened.state.passwordHash, identity.state.passwordHash);
});


test('restore CLI completes the owner-authenticated restore through a hidden TTY prompt', async t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = fixture(t);
  const targetRoot = path.join(source.root, 'cli-target');
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'src'), path.join(targetRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(targetRoot, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'bin', 'orient-data.js'),
    path.join(targetRoot, 'bin', 'orient-data.js'));
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(targetRoot, 'package.json'));
  const agentDataDirectory = path.join(targetRoot, 'data', 'agent');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  const ownerDataRoot = path.join(targetRoot, '.orient-data');
  const identityPath = path.join(ownerDataRoot, 'owner.json');
  const bootstrapPassword = 'BootstrapOwnerPassword123!';
  const currentPassword = 'RotatedOwnerPassword456!';
  const identity = new OwnerIdentityService({
    stateFile: identityPath,
    bootstrapPassword,
    ownerEmail: 'owner@example.test'
  });
  assert.equal(identity.state.mustChangePassword, true);
  const login = await identity.login({
    username: 'Admin', password: bootstrapPassword, sourceIp: '127.0.0.1'
  });
  assert.equal(login.passwordChangeRequired, true);
  const rotation = await identity.changePassword({
    token: login.token, password: currentPassword, confirmPassword: currentPassword
  });
  assert.equal(rotation.ok, true);
  assert.equal(identity.state.mustChangePassword, false);
  const identityBeforeRestore = fs.readFileSync(identityPath);

  const python = [
    'import os, pty, select, subprocess, sys, time',
    'master, slave = pty.openpty()',
    'proc = subprocess.Popen([sys.argv[1], sys.argv[2], "restore", sys.argv[3]], stdin=slave, stdout=slave, stderr=slave, close_fds=True, env=os.environ.copy())',
    'os.close(slave)',
    'output = bytearray()',
    'deadline = time.time() + 10',
    'while b"Current owner password" not in output and time.time() < deadline and proc.poll() is None:',
    '    ready, _, _ = select.select([master], [], [], 0.2)',
    '    if ready:',
    '        try: output.extend(os.read(master, 4096))',
    '        except OSError: break',
    'if b"Current owner password" in output and proc.poll() is None:',
    '    time.sleep(0.1)',
    '    os.write(master, sys.argv[4].encode() + b"\\n")',
    'while proc.poll() is None:',
    '    ready, _, _ = select.select([master], [], [], 0.2)',
    '    if ready:',
    '        try: output.extend(os.read(master, 4096))',
    '        except OSError: time.sleep(0.05)',
    'while True:',
    '    ready, _, _ = select.select([master], [], [], 0.1)',
    '    if not ready: break',
    '    try: output.extend(os.read(master, 4096))',
    '    except OSError: break',
    'os.close(master)',
    'sys.stdout.buffer.write(output)',
    'sys.exit(proc.returncode if proc.returncode is not None else 1)'
  ].join('\n');
  const env = {
    ...process.env,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
    ORIENT_TENANT_ID: 'tenant-a',
    ORIENT_PERSISTENCE: 'json',
    ORIENT_DATA_DIR: ''
  };
  const result = spawnSync('python3', ['-c', python, process.execPath,
    path.join(targetRoot, 'bin', 'orient-data.js'), source.archivePath, currentPassword], {
    cwd: targetRoot, env, encoding: 'utf8', timeout: 30000
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Current owner password \(input hidden\):/);
  assert.match(result.stdout, /"ok": true/);
  assert.doesNotMatch(result.stdout, new RegExp(currentPassword));
  assert.deepEqual(fs.readFileSync(identityPath), identityBeforeRestore);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetRoot, 'data', 'memories.json'), 'utf8')),
    [{ id: 'm1', tenantId: 'tenant-a', scope: 'personal', text: 'source memory' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDataDirectory, 'memory-audit.json'), 'utf8')),
    [{ id: 'a1', tenantId: 'tenant-a', scope: 'personal', action: 'memory.created' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ownerDataRoot, 'owner-work-profile.json'), 'utf8')),
    { version: 1, mode: 'plan-only', workingPreferences: 'source profile', updatedAt: null });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ownerDataRoot, 'owner-chat-conversation.json'), 'utf8')),
    { version: 1, messages: [{
      id: 'message-1', role: 'user', content: 'source conversation',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: null
    }] });
  const receiptRoot = path.join(agentDataDirectory, '.orient-restore');
  const restoreDirectories = fs.readdirSync(receiptRoot);
  assert.equal(restoreDirectories.length, 1);
  assert.equal(fs.existsSync(path.join(receiptRoot, restoreDirectories[0], 'final-journal.json')), true);
  assert.equal(fs.existsSync(path.join(agentDataDirectory, '.orient-maintenance.lock')), false);
});

test('single SIGKILL sweep covers restore durability boundaries and blocks pre-journal orphan temporaries', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = fixture(t);
  const password = 'CurrentOwnerPassword123!';
  const salt = Buffer.alloc(16, 7);
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex') + ':' + salt.toString('hex');
  const defaults = {
    memory: Buffer.from('[]\n'),
    audit: Buffer.from('[]\n'),
    profile: Buffer.from(JSON.stringify(DEFAULT_PROFILE) + '\n'),
    chat: Buffer.from(JSON.stringify(DEFAULT_CHAT) + '\n')
  };
  const targetNames = {
    memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json'
  };
  const modes = [
    { name: 'before-exists', exists: { memory: true, audit: true, profile: true, chat: true } },
    { name: 'before-absent', exists: { memory: false, audit: false, profile: false, chat: false } },
    { name: 'mixed', exists: { memory: true, audit: true, profile: false, chat: true } }
  ];
  const createTarget = (mode, index) => {
    const repoRoot = path.join(source.root, 'crash-targets', mode.name, String(index), 'repo');
    const dataRoot = path.join(repoRoot, 'data');
    const agentDataDirectory = path.join(dataRoot, 'agent');
    const ownerDataRoot = path.join(repoRoot, '.orient-data');
    fs.mkdirSync(agentDataDirectory, { recursive: true });
    fs.mkdirSync(ownerDataRoot, { recursive: true });
    const identityPath = path.join(ownerDataRoot, 'owner.json');
    fs.writeFileSync(identityPath, JSON.stringify({
      version: 1, username: 'Admin', email: 'owner@example.test',
      passwordHash, mustChangePassword: false, sessions: [], loginFailures: []
    }) + '\n', { mode: 0o600 });
    for (const key of Object.keys(targetNames)) {
      if (!mode.exists[key]) continue;
      const file = key === 'memory' ? path.join(dataRoot, targetNames[key])
        : key === 'audit' ? path.join(agentDataDirectory, targetNames[key])
          : path.join(ownerDataRoot, targetNames[key]);
      fs.writeFileSync(file, defaults[key], { mode: 0o600 });
    }
    return {
      repoRoot, dataFile: path.join(dataRoot, 'memories.json'),
      agentDataDirectory, ownerDataRoot, identityPath,
      identityBytes: fs.readFileSync(identityPath),
      before: Object.fromEntries(Object.entries(defaults).map(([key, bytes]) =>
        [key, mode.exists[key] ? bytes : null]))
    };
  };
  const preload = path.join(source.root, 'restore-crash-preload.cjs');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs');",
    "let count = 0;",
    "global.__ORIENT_RESTORE_BOUNDARY_COUNT = () => count;",
    "const tracked = ['writeFileSync','fsyncSync','renameSync','unlinkSync','mkdirSync','rmdirSync'];",
    "for (const name of tracked) {",
    "  const original = fs[name];",
    "  fs[name] = function(...args) {",
    "    if (name === 'writeFileSync' && global.__ORIENT_RESTORE_ARMED) {",
    "      count += 1;",
    "      if (Number(process.env.ORIENT_RESTORE_CRASH_AT) === count) process.kill(process.pid, 'SIGKILL');",
    "    }",
    "    const result = original.apply(this, args);",
    "    if (global.__ORIENT_RESTORE_ARMED) {",
    "      count += 1;",
    "      if (Number(process.env.ORIENT_RESTORE_CRASH_AT) === count) process.kill(process.pid, 'SIGKILL');",
    "    }",
    "    return result;",
    "  };",
    "}"
  ].join('\n'));
  const childScript = [
    "global.__ORIENT_RESTORE_ARMED = true;",
    "const { restoreArchive } = require(process.env.ORIENT_RESTORE_SERVICE);",
    "restoreArchive({",
    "  repoRoot: process.env.ORIENT_TARGET_REPO,",
    "  ownerDataRoot: process.env.ORIENT_TARGET_OWNER_ROOT,",
    "  dataFile: process.env.ORIENT_TARGET_MEMORY_FILE,",
    "  agentDataDirectory: process.env.ORIENT_TARGET_AGENT_DIR,",
    "  tenantId: 'tenant-a', archivePath: process.env.ORIENT_SOURCE_ARCHIVE,",
    "  password: 'CurrentOwnerPassword123!'",
    "});",
    "process.stdout.write('BOUNDARIES=' + global.__ORIENT_RESTORE_BOUNDARY_COUNT());"
  ].join('\n');
  const runChild = (target, crashAt) => spawnSync(process.execPath, ['-e', childScript], {
    encoding: 'utf8', timeout: 45000,
    env: {
      ...process.env,
      NODE_OPTIONS: '--require=' + preload,
      ORIENT_RESTORE_CRASH_AT: String(crashAt),
      ORIENT_RESTORE_SERVICE: path.resolve(__dirname, '../../../../src/infrastructure/backup/data-restore-service.js'),
      ORIENT_TARGET_REPO: target.repoRoot,
      ORIENT_TARGET_OWNER_ROOT: target.ownerDataRoot,
      ORIENT_TARGET_MEMORY_FILE: target.dataFile,
      ORIENT_TARGET_AGENT_DIR: target.agentDataDirectory,
      ORIENT_SOURCE_ARCHIVE: source.archivePath
    }
  });
  const expectedPayloads = new Map([
    ['memory', fs.readFileSync(source.dataFile)],
    ['audit', fs.readFileSync(path.join(source.agentDataDirectory, 'memory-audit.json'))],
    ['profile', fs.readFileSync(path.join(source.ownerDataRoot, 'owner-work-profile.json'))],
    ['chat', fs.readFileSync(path.join(source.ownerDataRoot, 'owner-chat-conversation.json'))]
  ]);
  const targetPaths = target => new Map([
    ['memory', target.dataFile],
    ['audit', path.join(target.agentDataDirectory, 'memory-audit.json')],
    ['profile', path.join(target.ownerDataRoot, 'owner-work-profile.json')],
    ['chat', path.join(target.ownerDataRoot, 'owner-chat-conversation.json')]
  ]);

  for (const mode of modes) {
    let preJournalOrphanBoundaries = 0;
    const baseline = createTarget(mode, 'baseline');
    const baselineResult = runChild(baseline, 0);
    assert.equal(baselineResult.status, 0, baselineResult.stderr);
    const boundaryMatch = /BOUNDARIES=(\d+)/.exec(baselineResult.stdout);
    assert.ok(boundaryMatch, baselineResult.stdout);
    const boundaryCount = Number(boundaryMatch[1]);
    assert.ok(boundaryCount >= 20, 'expected journal, STARTED/APPLIED, target, and receipt durability operations');

    for (let boundary = 1; boundary <= boundaryCount; boundary += 1) {
      const target = createTarget(mode, 'crash-' + boundary);
      const child = runChild(target, boundary);
      assert.equal(child.signal, 'SIGKILL',
        mode.name + ' boundary ' + boundary + ' did not terminate at the requested durable operation: ' + child.stderr);
      const paths = targetPaths(target);
      let preJournalOrphan = false;
      try {
        runStartupRecoveryGate({
          repoRoot: target.repoRoot,
          ownerDataRoot: target.ownerDataRoot,
          config: {
            persistenceMode: 'json', defaultTenantId: 'tenant-a',
            dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory
          },
          persistenceMode: 'json'
        });
      } catch (error) {
        if (error.code !== 'BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED') throw error;
        preJournalOrphan = true;
        preJournalOrphanBoundaries += 1;
        const orphanTemps = fs.readdirSync(target.agentDataDirectory)
          .filter(name => name.startsWith('.restore-journal.'));
        assert.ok(orphanTemps.length > 0, 'the unowned initial journal temporary must remain as evidence');
        assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
      }
      const allBefore = [...paths.entries()].every(([key, file]) => {
        const expected = target.before[key];
        return expected === null
          ? !fs.existsSync(file)
          : fs.existsSync(file) && fs.readFileSync(file).equals(expected);
      });
      const allRestored = [...paths.entries()].every(([key, file]) =>
        fs.existsSync(file) && fs.readFileSync(file).equals(expectedPayloads.get(key)));
      assert.ok(preJournalOrphan ? allBefore : (allBefore || allRestored),
        mode.name + ' boundary ' + boundary + ' left a third or mixed live-data state');
      assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
      assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);

      const receiptRoot = path.join(target.agentDataDirectory, '.orient-restore');
      const receipts = (fs.existsSync(receiptRoot) ? fs.readdirSync(receiptRoot) : []).flatMap(name => {
        const receipt = path.join(receiptRoot, name, 'final-journal.json');
        return fs.existsSync(receipt) ? [JSON.parse(fs.readFileSync(receipt, 'utf8'))] : [];
      });
      assert.ok(receipts.length <= 1, 'one restore operation must publish at most one receipt');
      if (receipts.length === 1) {
        assert.equal(receipts[0].state, allRestored ? 'COMMITTED' : 'ROLLED_BACK');
        assert.equal(receipts[0].version, 2);
        assert.equal(receipts[0].progress.length, 4);
      }
      for (const directory of [
        path.dirname(target.dataFile), target.agentDataDirectory, target.ownerDataRoot
      ]) {
        assert.equal(fs.readdirSync(directory).some(name =>
          name.startsWith('.orient-restore.') && name.endsWith('.tmp')), false);
      }
    }
    assert.equal(preJournalOrphanBoundaries, 4,
      mode.name + ' must expose all four initial-temp orphan boundaries: before/after write, after file fsync, and before rename');
  }

  // Continue the same sweep through recovery itself: ROLLING_BACK, per-target
  // before-image restoration, ROLLED_BACK, cleanup, and final-journal archival.
  const recoveryModes = ['before-exists', 'before-absent', 'mixed'];
  const makeRecoveryPreload = root => {
    const preloadPath = path.join(root, 'restore-recovery-sweep-preload.cjs');
    fs.writeFileSync(preloadPath, [
      "const fs = require('node:fs');",
      "let count = 0;",
      "global.__ORIENT_RESTORE_BOUNDARY_COUNT = () => count;",
      "const tracked = ['writeFileSync','fsyncSync','renameSync','unlinkSync','mkdirSync','rmdirSync'];",
      "for (const name of tracked) {",
      "  const original = fs[name];",
      "  fs[name] = function(...args) {",
      "    if (name === 'writeFileSync' && global.__ORIENT_RESTORE_ARMED) {",
      "      count += 1;",
      "      if (Number(process.env.ORIENT_RESTORE_CRASH_AT) === count) process.kill(process.pid, 'SIGKILL');",
      "    }",
      "    const result = original.apply(this, args);",
      "    if (global.__ORIENT_RESTORE_ARMED) {",
      "      count += 1;",
      "      if (Number(process.env.ORIENT_RESTORE_CRASH_AT) === count) process.kill(process.pid, 'SIGKILL');",
      "    }",
      "    return result;",
      "  };",
      "}"
    ].join('\n'));
    return preloadPath;
  };
  const recoveryScript = [
    "global.__ORIENT_RESTORE_ARMED = true;",
    "const { recoverRestoreJournal } = require(process.env.ORIENT_RESTORE_SERVICE);",
    "recoverRestoreJournal({",
    "  repoRoot: process.env.ORIENT_TARGET_REPO,",
    "  ownerDataRoot: process.env.ORIENT_TARGET_OWNER_ROOT,",
    "  dataFile: process.env.ORIENT_TARGET_MEMORY_FILE,",
    "  agentDataDirectory: process.env.ORIENT_TARGET_AGENT_DIR,",
    "  tenantId: 'tenant-a'",
    "});",
    "process.stdout.write('BOUNDARIES=' + global.__ORIENT_RESTORE_BOUNDARY_COUNT());"
  ].join('\n');
  const runRecoveryChild = (target, crashAt) => {
    const preload = makeRecoveryPreload(target.root);
    return spawnSync(process.execPath, ['-e', recoveryScript], {
      encoding: 'utf8', timeout: 45000,
      env: {
        ...process.env,
        NODE_OPTIONS: '--require=' + preload,
        ORIENT_RESTORE_CRASH_AT: String(crashAt),
        ORIENT_RESTORE_SERVICE: path.resolve(__dirname, '../../../../src/infrastructure/backup/data-restore-service.js'),
        ORIENT_TARGET_REPO: target.repoRoot,
        ORIENT_TARGET_OWNER_ROOT: target.ownerDataRoot,
        ORIENT_TARGET_MEMORY_FILE: target.dataFile,
        ORIENT_TARGET_AGENT_DIR: target.agentDataDirectory
      }
    });
  };
  for (const mode of recoveryModes) {
    const baseline = createApplyingRecoveryFixture(t, mode, 'baseline');
    const baselineResult = runRecoveryChild(baseline, 0);
    assert.equal(baselineResult.status, 0, baselineResult.stderr);
    const boundaryMatch = /BOUNDARIES=(\d+)/.exec(baselineResult.stdout);
    assert.ok(boundaryMatch, baselineResult.stdout);
    const boundaryCount = Number(boundaryMatch[1]);
    assert.ok(boundaryCount >= 10, 'expected rollback and terminal-archive durability boundaries');

    for (let boundary = 1; boundary <= boundaryCount; boundary += 1) {
      const target = createApplyingRecoveryFixture(t, mode, 'crash-' + boundary);
      const killed = runRecoveryChild(target, boundary);
      assert.equal(killed.signal, 'SIGKILL',
        mode + ' recovery boundary ' + boundary + ' did not terminate: ' + killed.stderr);
      const activePath = path.join(target.agentDataDirectory, 'restore-journal.json');
      if (fs.existsSync(activePath)) {
        const repeatedKill = runRecoveryChild(target, 1);
        assert.equal(repeatedKill.signal, 'SIGKILL',
          mode + ' repeated recovery interruption did not terminate: ' + repeatedKill.stderr);
      }
      runStartupRecoveryGate({
        repoRoot: target.repoRoot,
        ownerDataRoot: target.ownerDataRoot,
        config: {
          persistenceMode: 'json', defaultTenantId: 'tenant-a',
          dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory
        },
        persistenceMode: 'json'
      });
      const allBefore = Object.entries(target.targetPaths).every(([key, file]) => {
        const expected = target.exists[key] ? target.before[key] : null;
        return expected === null
          ? !fs.existsSync(file)
          : fs.existsSync(file) && fs.readFileSync(file).equals(expected);
      });
      assert.ok(allBefore, mode + ' recovery boundary ' + boundary + ' did not restore every before-image');
      assert.equal(fs.existsSync(activePath), false);
      const receiptPath = path.join(target.stageDir, 'final-journal.json');
      assert.equal(fs.existsSync(receiptPath), true);
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.equal(receipt.version, 2);
      assert.equal(receipt.state, 'ROLLED_BACK');
      assert.equal(receipt.progress.length, 4);
    }
  }
});
test('terminal COMMITTED recovery re-verifies every live target against payload hashes', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const restored = restoreArchive({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a', archivePath: source.archivePath, password: target.password
  });
  const receipt = fs.readFileSync(restored.receiptPath);
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'), receipt, { mode: 0o600 });
  fs.writeFileSync(target.dataFile, '[]\n', { mode: 0o600 });
  assert.throws(() => recoverRestoreJournal({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  }), { code: 'BACKUP_RESTORE_TARGET_STATE_MISMATCH' });
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), true);
});

test('terminal ROLLED_BACK recovery re-verifies before-image hashes before receipt cleanup', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const parsed = parseArchive(source.archivePath, 'tenant-a');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const stageDir = path.join(target.agentDataDirectory, '.orient-restore', restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const targetPaths = {
    memory: target.dataFile,
    audit: path.join(target.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(target.ownerDataRoot, 'owner-chat-conversation.json')
  };
  const names = { memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json' };
  const ids = { memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1' };
  const before = {
    memory: Buffer.from('[]\n'), audit: Buffer.from('[]\n'),
    profile: Buffer.from(JSON.stringify(DEFAULT_PROFILE) + '\n'),
    chat: Buffer.from(JSON.stringify(DEFAULT_CHAT) + '\n')
  };
  const targets = Object.keys(targetPaths).map(key => {
    const payload = parsed.payloads.get(names[key]);
    const entry = parsed.manifest.entries.find(item => item.name === names[key]);
    const beforeFile = 'before.' + key + '.' + restoreId + '.tmp';
    const payloadFile = 'payload.' + ids[key] + '.' + restoreId + '.tmp';
    fs.writeFileSync(path.join(stageDir, beforeFile), before[key], { mode: 0o600 });
    fs.writeFileSync(path.join(stageDir, payloadFile), payload, { mode: 0o600 });
    fs.writeFileSync(targetPaths[key], before[key], { mode: 0o600 });
    return { key, path: targetPaths[key], existed: true, beforeFile,
      beforeSize: before[key].length, beforeSha256: crypto.createHash('sha256').update(before[key]).digest('hex'),
      payloadFile, payloadSize: entry.size, payloadSha256: entry.sha256 };
  });
  const journal = withChecksum({ version: 1, restoreId, state: 'ROLLED_BACK', sequence: 4,
    createdAt: '2026-11-29T10:00:00.000Z', archiveSha256: parsed.archiveSha256,
    tenantId: 'tenant-a', targets });
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
  fs.writeFileSync(targetPaths.memory, 'tampered\n', { mode: 0o600 });
  assert.throws(() => recoverRestoreJournal({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: 'tenant-a'
  }), { code: 'BACKUP_RESTORE_TARGET_STATE_MISMATCH' });
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), true);
});

test('VALIDATING recovery verifies original target state and publishes a receipt', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const parsed = parseArchive(source.archivePath, 'tenant-a');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const stageDir = path.join(target.agentDataDirectory, '.orient-restore', restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const names = { memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json' };
  const ids = { memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1' };
  const targetPaths = { memory: target.dataFile,
    audit: path.join(target.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(target.ownerDataRoot, 'owner-chat-conversation.json') };
  const targets = Object.keys(targetPaths).map(key => {
    const payload = parsed.payloads.get(names[key]);
    const entry = parsed.manifest.entries.find(item => item.name === names[key]);
    const payloadFile = 'payload.' + ids[key] + '.' + restoreId + '.tmp';
    fs.writeFileSync(path.join(stageDir, payloadFile), payload, { mode: 0o600 });
    return { key, path: targetPaths[key], existed: false, beforeFile: null,
      beforeSize: null, beforeSha256: null, payloadFile,
      payloadSize: entry.size, payloadSha256: entry.sha256 };
  });
  const journal = withChecksum({ version: 1, restoreId, state: 'VALIDATING', sequence: 1,
    createdAt: '2026-11-29T10:00:00.000Z', archiveSha256: parsed.archiveSha256,
    tenantId: 'tenant-a', targets });
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
  // A crash in VALIDATING can happen before the per-restore staging directory is created.
  fs.rmSync(stageDir, { recursive: true, force: true });
  const result = recoverRestoreJournal({ repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot, dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory, tenantId: 'tenant-a' });
  assert.equal(result.action, 'discard-unapplied-restore');
  const receiptPath = path.join(stageDir, 'final-journal.json');
  assert.equal(fs.existsSync(receiptPath), true);
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).state, 'ROLLED_BACK');
  for (const file of Object.values(targetPaths)) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
});

test('unapplied recovery fails closed when a target has moved to a third state', t => {
  const source = fixture(t);
  const target = targetFixture(source);
  const parsed = parseArchive(source.archivePath, 'tenant-a');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const stageDir = path.join(target.agentDataDirectory, '.orient-restore', restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const names = { memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json' };
  const ids = { memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1' };
  const targetPaths = { memory: target.dataFile,
    audit: path.join(target.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(target.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(target.ownerDataRoot, 'owner-chat-conversation.json') };
  const targets = Object.keys(targetPaths).map(key => {
    const payload = parsed.payloads.get(names[key]);
    const entry = parsed.manifest.entries.find(item => item.name === names[key]);
    const payloadFile = 'payload.' + ids[key] + '.' + restoreId + '.tmp';
    fs.writeFileSync(path.join(stageDir, payloadFile), payload, { mode: 0o600 });
    return { key, path: targetPaths[key], existed: false, beforeFile: null,
      beforeSize: null, beforeSha256: null, payloadFile,
      payloadSize: entry.size, payloadSha256: entry.sha256 };
  });
  const journal = withChecksum({ version: 1, restoreId, state: 'PREPARED', sequence: 3,
    createdAt: '2026-11-29T10:00:00.000Z', archiveSha256: parsed.archiveSha256,
    tenantId: 'tenant-a', targets });
  fs.writeFileSync(path.join(target.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
  fs.writeFileSync(targetPaths.memory, 'unexpected external write\n', { mode: 0o600 });
  assert.throws(() => recoverRestoreJournal({ repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot, dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory, tenantId: 'tenant-a' }),
  { code: 'BACKUP_RESTORE_TARGET_STATE_MISMATCH' });
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), true);
});


test('a concurrent restore process is rejected by the shared maintenance lock', t => {
  if (process.platform !== 'linux') return t.skip('maintenance lock concurrency fixture requires Linux');
  const source = fixture(t);
  const target = targetFixture(source);
  const { acquireMaintenanceLock } = require('../../../../src/infrastructure/backup/maintenance-lock');
  const lock = acquireMaintenanceLock({ repoRoot: target.repoRoot, kind: 'maintenance' });
  try {
    const lockModule = path.resolve(__dirname, '../../../../src/infrastructure/backup/maintenance-lock.js');
    const script = [
      "const { acquireMaintenanceLock } = require(" + JSON.stringify(lockModule) + ");",
      "try { acquireMaintenanceLock({ repoRoot: process.env.ORIENT_TARGET_REPO, kind: 'maintenance' }); process.exit(0); }",
      "catch (error) { process.stderr.write(error.code || error.message); process.exit(9); }"
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, ORIENT_TARGET_REPO: target.repoRoot }
    });
    assert.equal(result.status, 9, result.error?.message || result.stderr + result.stdout);
    assert.match(result.stderr, /BACKUP_IN_PROGRESS/);
  } finally {
    lock.release();
  }
});


function makeCleanupJournal(state, restoreId, sequence) {
  const sourceIds = {
    memory: 'memory.personal.v1', audit: 'memory.audit.personal.v1',
    profile: 'owner.work-profile.v1', chat: 'owner.chat-conversation.v1'
  };
  const targetPaths = {
    memory: state.dataFile,
    audit: path.join(state.agentDataDirectory, 'memory-audit.json'),
    profile: path.join(state.ownerDataRoot, 'owner-work-profile.json'),
    chat: path.join(state.ownerDataRoot, 'owner-chat-conversation.json')
  };
  const emptyHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const targets = ['memory', 'audit', 'profile', 'chat'].map(key => ({
    key, path: targetPaths[key], existed: false,
    beforeFile: null, beforeSize: null, beforeSha256: null,
    payloadFile: 'payload.' + sourceIds[key] + '.' + restoreId + '.tmp',
    payloadSize: 0, payloadSha256: emptyHash
  }));
  return withChecksum({
    version: 1, restoreId, state: 'STAGING', sequence,
    createdAt: '2026-11-30T00:00:00.000Z',
    archiveSha256: 'a'.repeat(64), tenantId: 'tenant-a', targets
  });
}

function writeActiveCleanupJournal(state, journal) {
  fs.writeFileSync(path.join(state.agentDataDirectory, 'restore-journal.json'),
    canonicalStringify(journal), { mode: 0o600 });
}

function cleanupContext(state) {
  return {
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
    dataFile: state.dataFile, agentDataDirectory: state.agentDataDirectory,
    tenantId: 'tenant-a'
  };
}

test('cleanupJournalTemps rejects a different active restoreId and a different active sequence', t => {
  const state = fixture(t);
  const active = makeCleanupJournal(state, '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01', 7);
  writeActiveCleanupJournal(state, active);
  assert.throws(() => cleanupJournalTemps(cleanupContext(state),
    { ...active, restoreId: '8d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01' }),
  { code: 'BACKUP_RESTORE_JOURNAL_OWNERSHIP_LOST' });
  assert.throws(() => cleanupJournalTemps(cleanupContext(state),
    { ...active, sequence: 6 }),
  { code: 'BACKUP_RESTORE_JOURNAL_OWNERSHIP_LOST' });
});

test('cleanupJournalTemps preserves a same-prefix temporary that is not exactly sequence n+1', t => {
  const state = fixture(t);
  const active = makeCleanupJournal(state, '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01', 7);
  writeActiveCleanupJournal(state, active);
  const unexpected = path.join(state.agentDataDirectory, '.restore-journal.' + active.restoreId + '.9.tmp');
  fs.writeFileSync(unexpected, 'unexpected sequence', { mode: 0o600 });
  assert.throws(() => cleanupJournalTemps(cleanupContext(state), active),
    { code: 'BACKUP_RESTORE_TEMP_UNEXPECTED' });
  assert.equal(fs.readFileSync(unexpected, 'utf8'), 'unexpected sequence');
});

test('cleanupJournalTemps deletes the exact n+1 partial temporary when its active journal authorizes it', t => {
  const state = fixture(t);
  const active = makeCleanupJournal(state, '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01', 7);
  writeActiveCleanupJournal(state, active);
  const expected = path.join(state.agentDataDirectory, '.restore-journal.' + active.restoreId + '.8.tmp');
  fs.writeFileSync(expected, '{partial journal bytes', { mode: 0o600 });
  cleanupJournalTemps(cleanupContext(state), active);
  assert.equal(fs.existsSync(expected), false);
});

test('cleanupJournalTemps preserves unsafe symlink, hard-link, and mode variants', t => {
  for (const kind of ['symlink', 'hardlink', 'mode']) {
    const state = fixture(t);
    const active = makeCleanupJournal(state, '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01', 7);
    writeActiveCleanupJournal(state, active);
    const file = path.join(state.agentDataDirectory, '.restore-journal.' + active.restoreId + '.8.tmp');
    const outside = path.join(state.root, 'outside-temp');
    fs.writeFileSync(outside, 'evidence', { mode: 0o600 });
    if (kind === 'symlink') fs.symlinkSync(outside, file);
    else if (kind === 'hardlink') fs.linkSync(outside, file);
    else fs.writeFileSync(file, 'unsafe mode', { mode: 0o640 });
    assert.throws(() => cleanupJournalTemps(cleanupContext(state), active),
      { code: 'BACKUP_RESTORE_TEMP_UNSAFE' });
    assert.equal(fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink(), true,
      kind + ' evidence must be preserved');
  }
});

test('startup recovery removes the exact next-sequence temp for every active journal state', t => {
  const states = ['VALIDATING', 'STAGING', 'PREPARED', 'APPLYING', 'ROLLING_BACK', 'COMMITTED', 'ROLLED_BACK'];
  const source = fixture(t);
  for (const journalState of states) {
    const state = targetFixture(source, 'active-state-' + journalState.toLowerCase());
    const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
    const active = makeCleanupJournal(state, restoreId, 7);
    active.state = journalState;
    const journal = withChecksum(active);
    const stageDir = path.join(state.agentDataDirectory, '.orient-restore', restoreId);
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    for (const target of journal.targets) {
      fs.writeFileSync(path.join(stageDir, target.payloadFile), Buffer.alloc(0), { mode: 0o600 });
      if (journalState === 'COMMITTED') fs.writeFileSync(target.path, Buffer.alloc(0), { mode: 0o600 });
    }
    writeActiveCleanupJournal(state, journal);
    const next = path.join(state.agentDataDirectory, '.restore-journal.' + restoreId + '.8.tmp');
    fs.writeFileSync(next, '{possibly partial next journal', { mode: 0o600 });
    assert.doesNotThrow(() => runStartupRecoveryGate({
      repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot,
      config: {
        persistenceMode: 'json', defaultTenantId: 'tenant-a',
        dataFile: state.dataFile, agentDataDirectory: state.agentDataDirectory
      },
      persistenceMode: 'json'
    }), journalState + ' must recover without treating its authorized n+1 temp as an orphan');
    assert.equal(fs.existsSync(next), false, journalState + ' must resolve the exact n+1 temp');
    assert.equal(fs.existsSync(path.join(state.agentDataDirectory, 'restore-journal.json')), false);
    assert.ok(fs.existsSync(path.join(stageDir, 'final-journal.json')),
      journalState + ' must publish a terminal receipt');
  }
});

test('JSON owner export/restore excludes separate user conversations and leaves target history intact', t=>{
  if(process.platform!=='linux')return t.skip('native Linux conversation storage');
  const {seedConversation,assertNoCanary}=require('../../../helpers/conversation-backup-fixture');
  const source=fixture(t),target=targetFixture(source);
  const sourceChat=seedConversation(source.repoRoot,'json','tenant-a');
  const targetChat=seedConversation(target.repoRoot,'json','tenant-a');
  const beforeSource=sourceChat.snapshot(),beforeTarget=targetChat.snapshot();
  const archive=path.join(source.root,'outside','private-chat-exclusion.orient');
  makeArchive({repoRoot:source.repoRoot,ownerDataRoot:source.ownerDataRoot,tenantId:'tenant-a',
    appVersion:'test',destination:archive});
  assert.equal(parseArchive(archive,'tenant-a').payloads.size,4);
  const res=restoreArchive({repoRoot:target.repoRoot,ownerDataRoot:target.ownerDataRoot,dataFile:target.dataFile,
    agentDataDirectory:target.agentDataDirectory,tenantId:'tenant-a',archivePath:archive,password:target.password});
  assert.equal(res.ok,true);
  assert.equal(res.restoredTargets,4);
  assert.deepEqual(sourceChat.snapshot(),beforeSource);
  assert.deepEqual(targetChat.snapshot(),beforeTarget);
  assertNoCanary(assert,source.root,[sourceChat.input,sourceChat.answer,targetChat.input,targetChat.answer],
    [sourceChat.root,sourceChat.legacyRoot,targetChat.root,targetChat.legacyRoot]);
  if(fs.existsSync(path.join(repoRoot,'orient.log'))) {
    const log=fs.readFileSync(path.join(repoRoot,'orient.log'));
    for(const canary of [sourceChat.input,sourceChat.answer,targetChat.input,targetChat.answer])assert.ok(!log.includes(canary));
  }
});

test('JSON owner export and restore exclude actual v3 not-ready conversation bytes', t=>{
  if(process.platform!=='linux')return t.skip('native Linux conversation storage');
  const {seedConversationV3,assertNoCanary}=require('../../../helpers/conversation-backup-fixture');
  const source=fixture(t),target=targetFixture(source);
  const sourceChat=seedConversationV3(source.repoRoot,'json','tenant-a');
  const targetChat=seedConversationV3(target.repoRoot,'json','tenant-a');
  const beforeSource=sourceChat.snapshot(),beforeTarget=targetChat.snapshot();
  const archive=path.join(source.root,'outside','v3-chat-exclusion.orient');
  makeArchive({repoRoot:source.repoRoot,ownerDataRoot:source.ownerDataRoot,tenantId:'tenant-a',appVersion:'test',destination:archive});
  assert.equal(parseArchive(archive,'tenant-a').payloads.size,4);
  const res=restoreArchive({repoRoot:target.repoRoot,ownerDataRoot:target.ownerDataRoot,dataFile:target.dataFile,
    agentDataDirectory:target.agentDataDirectory,tenantId:'tenant-a',archivePath:archive,password:target.password});
  assert.equal(res.ok,true);assert.deepEqual(sourceChat.snapshot(),beforeSource);assert.deepEqual(targetChat.snapshot(),beforeTarget);
  assertNoCanary(assert,source.root,[sourceChat.input,targetChat.input],[sourceChat.root,targetChat.root]);
});
