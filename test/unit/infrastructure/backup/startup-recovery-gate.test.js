'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const repoRoot = path.resolve(__dirname, '../../../../');
const { runStartupRecoveryGate, inspectRecoveryJournals } = require('../../../../src/infrastructure/backup/startup-recovery-gate');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-startup-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const agentDataDirectory = path.join(repoRoot, 'data', 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  const config = {
    persistenceMode: 'json',
    dataFile: path.join(repoRoot, 'data', 'memories.json'),
    agentDataDirectory
  };
  return {
    root, repoRoot, agentDataDirectory, ownerDataRoot, config,
    restoreJournal: path.join(agentDataDirectory, 'restore-journal.json'),
    memoryJournal: path.join(agentDataDirectory, 'memory-transaction-journal.json'),
    memoryFile: config.dataFile,
    auditFile: path.join(agentDataDirectory, 'memory-audit.json')
  };
}

function run(state, persistenceMode = 'json') {
  return runStartupRecoveryGate({
    repoRoot: state.repoRoot, config: state.config,
    ownerDataRoot: state.ownerDataRoot, persistenceMode
  });
}

for (const persistenceMode of ['json', 'sqlite']) {
  test('missing data/agent on fresh startup is clear without creating files (' + persistenceMode + ')', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-startup-missing-agent-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repoRoot = path.join(root, 'repo');
    const ownerDataRoot = path.join(repoRoot, '.orient-data');
    const dataDirectory = path.join(repoRoot, 'data');
    const agentDataDirectory = path.join(dataDirectory, 'agent');
    fs.mkdirSync(ownerDataRoot, { recursive: true });
    const config = { persistenceMode, dataFile: path.join(dataDirectory, 'memories.json'), agentDataDirectory };
    const state = { repoRoot, ownerDataRoot, config };
    assert.equal(fs.existsSync(dataDirectory), false);
    assert.deepEqual(run(state, persistenceMode), { recovered: false, journal: null });
    assert.equal(fs.existsSync(dataDirectory), false);
    assert.deepEqual(fs.readdirSync(repoRoot), ['.orient-data']);
    assert.deepEqual(fs.readdirSync(ownerDataRoot), []);
    fs.mkdirSync(dataDirectory);
    const unrelated = path.join(dataDirectory, 'sentinel.txt');
    fs.writeFileSync(unrelated, 'keep');
    assert.deepEqual(run(state, persistenceMode), { recovered: false, journal: null });
    assert.equal(fs.existsSync(agentDataDirectory), false);
    assert.deepEqual(fs.readdirSync(dataDirectory), ['sentinel.txt']);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  });
}

test('startup does not treat an existing directory enumeration failure as absence', t => {
  const state = setup(t);
  const original = fs.readdirSync;
  const error = Object.assign(new Error('synthetic enumeration failure'), { code: 'ENOENT' });
  t.mock.method(fs, 'readdirSync', function (target, ...args) {
    if (target === state.agentDataDirectory) throw error;
    return original.call(this, target, ...args);
  });
  assert.throws(() => run(state), e => e === error);
  assert.equal(fs.existsSync(state.agentDataDirectory), true);
});

test('startup preserves dangling agent directory and parent links rather than treating them as missing', t => {
  const state = setup(t);
  fs.rmdirSync(state.agentDataDirectory);
  const danglingTarget = path.join(state.root, 'target');
  fs.mkdirSync(danglingTarget);
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(danglingTarget, state.agentDataDirectory, symlinkType);
  fs.rmdirSync(danglingTarget);
  assert.throws(() => run(state), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
  assert.equal(fs.lstatSync(state.agentDataDirectory).isSymbolicLink(), true);
  fs.rmSync(state.agentDataDirectory, { force: true });
  const dataDirectory = path.dirname(state.agentDataDirectory);
  fs.rmdirSync(dataDirectory);
  fs.mkdirSync(danglingTarget);
  fs.symlinkSync(danglingTarget, dataDirectory, symlinkType);
  fs.rmdirSync(danglingTarget);
  assert.throws(() => run(state), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
  assert.equal(fs.lstatSync(dataDirectory).isSymbolicLink(), true);
});

test('startup does not suppress non-ENOENT enumeration errors', t => {
  const state = setup(t);
  const original = fs.readdirSync;
  const error = Object.assign(new Error('synthetic denied enumeration'), { code: 'EACCES' });
  t.mock.method(fs, 'readdirSync', function (target, ...args) {
    if (target === state.agentDataDirectory) throw error;
    return original.call(this, target, ...args);
  });
  assert.throws(() => run(state), e => e === error);
});

function inspect(state) {
  return inspectRecoveryJournals({
    repoRoot: state.repoRoot, config: state.config, ownerDataRoot: state.ownerDataRoot
  });
}

test('inspection reports genuinely absent data/agent as clear without creating files', t => {
  const state = setup(t);
  const dataDirectory = path.dirname(state.agentDataDirectory);
  fs.rmdirSync(state.agentDataDirectory);
  fs.rmdirSync(dataDirectory);
  const expectAbsent = () => {
    const result = inspect(state);
    assert.equal(result.status, 'clear');
    assert.equal(result.conflict, false);
    assert.equal(result.journals.restore.present, false);
    assert.equal(result.journals.memory.present, false);
    assert.deepEqual(result.orphanTemps, { present: false, recoverable: false, count: 0, candidates: [] });
    assert.equal(fs.existsSync(state.agentDataDirectory), false);
    assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
  };
  expectAbsent();
  assert.deepEqual(fs.readdirSync(state.repoRoot), ['.orient-data']);
  fs.mkdirSync(dataDirectory);
  const unrelated = path.join(dataDirectory, 'sentinel.txt');
  fs.writeFileSync(unrelated, 'keep');
  expectAbsent();
  assert.deepEqual(fs.readdirSync(dataDirectory), ['sentinel.txt']);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

for (const linkLocation of ['leaf', 'parent']) {
  test('inspection fails closed on a dangling agent directory ' + linkLocation + ' link', t => {
    const state = setup(t);
    const link = linkLocation === 'leaf' ? state.agentDataDirectory : path.dirname(state.agentDataDirectory);
    fs.rmdirSync(state.agentDataDirectory);
    if (linkLocation === 'parent') fs.rmdirSync(link);
    const danglingTarget = path.join(state.root, 'target');
    fs.mkdirSync(danglingTarget);
    fs.symlinkSync(danglingTarget, link, process.platform === 'win32' ? 'junction' : 'dir');
    fs.rmdirSync(danglingTarget);
    const destination = fs.readlinkSync(link);
    assert.throws(() => inspect(state), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ });
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(link), destination);
    assert.equal(fs.existsSync(danglingTarget), false);
    assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
  });
}

for (const code of ['ENOENT', 'EACCES']) {
  test('inspection preserves an existing directory and propagates enumeration ' + code, t => {
    const state = setup(t);
    const sentinel = path.join(state.agentDataDirectory, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep');
    const original = fs.readdirSync;
    const error = Object.assign(new Error('synthetic enumeration failure'), { code });
    t.mock.method(fs, 'readdirSync', function (target, ...args) {
      if (target === state.agentDataDirectory) throw error;
      return original.call(this, target, ...args);
    });
    assert.throws(() => inspect(state), e => e === error);
    assert.equal(fs.lstatSync(state.agentDataDirectory).isDirectory(), true);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  });
}

test('blocks both journals in one snapshot before changing either', t => {
  const state = setup(t);
  fs.writeFileSync(state.restoreJournal, '{corrupt restore journal', { mode: 0o600 });
  fs.writeFileSync(state.memoryJournal, '{corrupt memory journal', { mode: 0o600 });
  const beforeRestore = fs.readFileSync(state.restoreJournal);
  const beforeMemory = fs.readFileSync(state.memoryJournal);
  assert.throws(() => run(state), error => {
    assert.equal(error.code, 'BACKUP_RECOVERY_JOURNALS_CONFLICT');
    assert.ok(error.message.includes(state.restoreJournal));
    assert.ok(error.message.includes(state.memoryJournal));
    assert.match(error.message, /config\.dataFile default/);
    assert.match(error.message, /config\.agentDataDirectory default/);
    return true;
  });
  assert.deepEqual(fs.readFileSync(state.restoreJournal), beforeRestore);
  assert.deepEqual(fs.readFileSync(state.memoryJournal), beforeMemory);
});

test('rejects a restore journal alone without deleting or modifying it', t => {
  const state = setup(t);
  fs.writeFileSync(state.restoreJournal, '{not yet recoverable', { mode: 0o600 });
  const before = fs.readFileSync(state.restoreJournal);
  assert.throws(() => run(state), { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
  assert.deepEqual(fs.readFileSync(state.restoreJournal), before);
});

test('rejects a corrupt restore journal under SQLite without deleting or modifying it', t => {
  const state = setup(t);
  fs.writeFileSync(state.restoreJournal, '{restore journal bytes}', { mode: 0o600 });
  const before = fs.readFileSync(state.restoreJournal);
  assert.throws(() => run(state, 'sqlite'), { code: 'BACKUP_RESTORE_JOURNAL_INVALID' });
  assert.deepEqual(fs.readFileSync(state.restoreJournal), before);
});

test('rejects a JSON memory journal when SQLite is selected and preserves it', t => {
  const state = setup(t);
  fs.writeFileSync(state.memoryJournal, '{unexpected json journal', { mode: 0o600 });
  const before = fs.readFileSync(state.memoryJournal);
  assert.throws(() => run(state, 'sqlite'), { code: 'BACKUP_SQLITE_JSON_JOURNAL_UNEXPECTED' });
  assert.deepEqual(fs.readFileSync(state.memoryJournal), before);
});

test('recovers a prepared JSON memory transaction before adapter creation', t => {
  const state = setup(t);
  fs.writeFileSync(state.memoryFile, '[{"id":"partial"}]\n', { mode: 0o600 });
  fs.writeFileSync(state.auditFile, '[{"id":"partial-audit"}]\n', { mode: 0o600 });
  const journal = {
    version: 1,
    id: 'startup-recovery-test',
    phase: 'prepared',
    createdAt: '2026-11-29T10:00:00.000Z',
    snapshots: [
      { path: state.memoryFile, exists: true, content: '[]\n' },
      { path: state.auditFile, exists: true, content: '[]\n' }
    ]
  };
  fs.writeFileSync(state.memoryJournal, JSON.stringify(journal), { mode: 0o600 });
  const result = run(state);
  assert.equal(result.recovered, true);
  assert.equal(result.journal, 'memory-transaction-journal.json');
  assert.equal(fs.readFileSync(state.memoryFile, 'utf8'), '[]\n');
  assert.equal(fs.readFileSync(state.auditFile, 'utf8'), '[]\n');
  assert.equal(fs.existsSync(state.memoryJournal), false);
});


test('preserves a well-formed temporary whose restoreId has no validated active journal', t => {
  const state = setup(t);
  const temporary = path.join(state.agentDataDirectory,
    '.restore-journal.9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01.1.tmp');
  const original = Buffer.from('{"partial":true}');
  fs.writeFileSync(temporary, original, { mode: 0o600 });
  assert.throws(() => run(state), { code: 'BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED' });
  assert.deepEqual(fs.readFileSync(temporary), original);
});

test('fails closed on an unrecognized restore journal temporary name', t => {
  const state = setup(t);
  const temporary = path.join(state.agentDataDirectory, '.restore-journal.untrusted.tmp');
  fs.writeFileSync(temporary, 'untrusted', { mode: 0o600 });
  assert.throws(() => run(state), { code: 'BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE' });
  assert.equal(fs.existsSync(temporary), true);
});


test('read-only inspection reports both corrupt journal names as a conflict without changing either', t => {
  const state = setup(t);
  fs.writeFileSync(state.restoreJournal, '{corrupt restore', { mode: 0o600 });
  fs.writeFileSync(state.memoryJournal, '{corrupt memory', { mode: 0o600 });
  const beforeRestore = fs.readFileSync(state.restoreJournal);
  const beforeMemory = fs.readFileSync(state.memoryJournal);
  const result = inspectRecoveryJournals({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot, config: state.config
  });
  assert.equal(result.status, 'conflict');
  assert.equal(result.conflict, true);
  assert.equal(result.journals.restore.present, true);
  assert.equal(result.journals.memory.present, true);
  assert.deepEqual(fs.readFileSync(state.restoreJournal), beforeRestore);
  assert.deepEqual(fs.readFileSync(state.memoryJournal), beforeMemory);
});

test('Runtime and standalone website entrypoints block before persistence files or listeners on a corrupt restore journal', t => {
  if (process.platform !== 'linux') return t.skip('startup recovery integration fixture requires native Linux');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-startup-entrypoint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(repoRoot, 'src'), path.join(root, 'src'), { recursive: true });
  for (const file of ['app.js', 'server.js', 'package.json']) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  const agentDataDirectory = path.join(root, 'data', 'agent');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  const ownerDataRoot = path.join(root, '.orient-data');
  const restoreJournal = path.join(agentDataDirectory, 'restore-journal.json');
  fs.writeFileSync(restoreJournal, '{"broken":', { mode: 0o600 });

  for (const entrypoint of ['app.js', 'server.js']) {
    const result = spawnSync(process.execPath, [path.join(root, entrypoint)], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        NODE_PATH: path.join(repoRoot, 'node_modules'),
        ORIENT_DATA_DIR: '',
        ORIENT_PERSISTENCE: 'json',
        ORIENT_TENANT_ID: 'tenant-a',
        PORT: '0'
      }
    });
    assert.notEqual(result.status, 0, entrypoint + ' unexpectedly started with a corrupt restore journal');
    assert.match(result.stderr + result.stdout, /BACKUP_RESTORE_JOURNAL_INVALID/,
      entrypoint + ' did not fail through the restore recovery gate');
    assert.equal(fs.existsSync(path.join(root, 'data', 'memories.json')), false);
    assert.equal(fs.existsSync(path.join(agentDataDirectory, 'memory-audit.json')), false);
    assert.equal(fs.existsSync(path.join(ownerDataRoot, 'owner-work-profile.json')), false);
    assert.equal(fs.existsSync(path.join(ownerDataRoot, 'owner-chat-conversation.json')), false);
    assert.equal(fs.existsSync(path.join(agentDataDirectory, '.orient-maintenance.lock')), false);
  }
});


test('read-only inspection reports memory transaction journal schema and checksum without mutation', t => {
  const state = setup(t);
  const journal = {
    version: 1, id: 'inspect-memory-journal', phase: 'prepared',
    createdAt: '2026-11-29T10:00:00.000Z',
    snapshots: [{ path: state.memoryFile, exists: true, content: '[]\n' }],
    checksum: 'a'.repeat(64)
  };
  fs.writeFileSync(state.memoryJournal, JSON.stringify(journal), { mode: 0o600 });
  const before = fs.readFileSync(state.memoryJournal);
  const result = inspectRecoveryJournals({
    repoRoot: state.repoRoot, ownerDataRoot: state.ownerDataRoot, config: state.config
  });
  assert.equal(result.journals.memory.present, true);
  assert.equal(result.journals.memory.parsed, true);
  assert.equal(result.journals.memory.schema.version, 1);
  assert.equal(result.journals.memory.schema.phase, 'prepared');
  assert.equal(result.journals.memory.schema.snapshotCount, 1);
  assert.deepEqual(result.journals.memory.schema.fields,
    ['checksum', 'createdAt', 'id', 'phase', 'snapshots', 'version']);
  assert.equal(result.journals.memory.checksum, journal.checksum);
  assert.deepEqual(fs.readFileSync(state.memoryJournal), before);
});

test('PostgreSQL startup with genuinely absent local agent directory is clear and makes no files', t => {
  const state = setup(t);
  fs.rmdirSync(state.agentDataDirectory);
  assert.deepEqual(run(state, 'postgres'), { recovered: false, journal: null });
  assert.equal(inspect(state).status, 'clear');
  assert.equal(fs.existsSync(state.agentDataDirectory), false);
  assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
});

for (const location of ['leaf', 'parent']) {
  test('PostgreSQL startup and inspect reject a dangling ' + location + ' link with actionable error', t => {
    const state = setup(t);
    fs.rmdirSync(state.agentDataDirectory);
    const link = location === 'leaf' ? state.agentDataDirectory : path.dirname(state.agentDataDirectory);
    if (location === 'parent') fs.rmdirSync(link);
    const target = path.join(state.root, 'missing');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    fs.rmdirSync(target);
    const expected = { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE', message: /Preserve.*Do not delete or rename/ };
    assert.throws(() => run(state, 'postgres'), expected);
    assert.throws(() => inspect(state), expected);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
  });
}

for (const code of ['ENOENT', 'EACCES']) {
  test('PostgreSQL startup propagates existing directory scan ' + code + ' without recovery', t => {
    const state = setup(t);
    const sentinel = path.join(state.agentDataDirectory, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep');
    const original = fs.readdirSync;
    const error = Object.assign(new Error('synthetic read failure'), { code });
    t.mock.method(fs, 'readdirSync', function(target, ...args) {
      if (target === state.agentDataDirectory) throw error;
      return original.call(this, target, ...args);
    });
    assert.throws(() => run(state, 'postgres'), e => e === error);
    assert.throws(() => inspect(state), e => e === error);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
  });
}

test('PostgreSQL startup refuses orphan artifact without running restore recovery', t => {
  const state = setup(t);
  const orphan = path.join(state.agentDataDirectory, '.restore-journal.9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01.1.tmp');
  fs.writeFileSync(orphan, '{"partial":true}', { mode: 0o600 });
  const before = fs.readFileSync(orphan);
  assert.equal(inspect(state).status, 'restore-orphan-temp-recovery-required');
  assert.throws(() => run(state, 'postgres'), { code: 'BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED' });
  assert.deepEqual(fs.readFileSync(orphan), before);
  assert.deepEqual(fs.readdirSync(state.agentDataDirectory), [path.basename(orphan)]);
  assert.deepEqual(fs.readdirSync(state.ownerDataRoot), []);
});
