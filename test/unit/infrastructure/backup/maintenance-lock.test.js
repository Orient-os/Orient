'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { acquireMaintenanceLock, readLock } = require('../../../../src/infrastructure/backup/maintenance-lock');

function readFileSnapshot(filePath) {
  const descriptor = fs.openSync(filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    assert.equal(stat.isFile(), true);
    const bytes = fs.readFileSync(descriptor);
    const finalStat = fs.fstatSync(descriptor);
    assert.equal(finalStat.dev, stat.dev);
    assert.equal(finalStat.ino, stat.ino);
    assert.equal(finalStat.size, stat.size);
    assert.equal(finalStat.mtimeMs, stat.mtimeMs);
    assert.equal(finalStat.ctimeMs, stat.ctimeMs);
    assert.equal(bytes.length, stat.size);
    return { stat, bytes };
  } finally {
    fs.closeSync(descriptor);
  }
}

test('maintenance lock is exclusive across independent acquisitions and releases only its inode', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = acquireMaintenanceLock({ repoRoot: root, kind: 'runtime' });
  assert.equal(first.supported, true);
  assert.equal(readLock(first.lockPath).owner.nonce, first.owner.nonce);
  assert.throws(() => acquireMaintenanceLock({ repoRoot: root, kind: 'maintenance' }), {
    code: 'BACKUP_IN_PROGRESS'
  });
  const child = spawnSync(process.execPath, ['-e', [
    "const { acquireMaintenanceLock } = require(process.argv[1]);",
    "try { acquireMaintenanceLock({ repoRoot: process.env.ORIENT_LOCK_ROOT, kind: 'maintenance' }); process.exit(0); }",
    "catch (error) { process.stderr.write(error.code || error.message); process.exit(3); }"
  ].join('\n') , path.resolve(__dirname, '../../../../src/infrastructure/backup/maintenance-lock.js')], {
    encoding: 'utf8',
    env: { ...process.env, ORIENT_LOCK_ROOT: root }
  });
  assert.equal(child.status, 3, child.stderr);
  assert.match(child.stderr, /BACKUP_IN_PROGRESS/);
  assert.equal(first.release(), true);
  assert.equal(readLock(first.lockPath), null);

  const maintenance = acquireMaintenanceLock({ repoRoot: root, kind: 'maintenance' });
  const runtimeChild = spawnSync(process.execPath, ['-e', [
    "const { acquireMaintenanceLock } = require(process.argv[1]);",
    "try { acquireMaintenanceLock({ repoRoot: process.env.ORIENT_LOCK_ROOT, kind: 'runtime' }); process.exit(0); }",
    "catch (error) { process.stderr.write(error.code || error.message); process.exit(3); }"
  ].join('\n'), path.resolve(__dirname, '../../../../src/infrastructure/backup/maintenance-lock.js')], {
    encoding: 'utf8',
    env: { ...process.env, ORIENT_LOCK_ROOT: root }
  });
  assert.equal(runtimeChild.status, 3, runtimeChild.stderr);
  assert.match(runtimeChild.stderr, /BACKUP_IN_PROGRESS/);
  maintenance.release();
});

test('malformed lock is never treated as an absent or reclaimable lock', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-corrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  fs.writeFileSync(lockPath, '{broken');
  assert.throws(() => acquireMaintenanceLock({ repoRoot: root, kind: 'runtime' }), {
    code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
  });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{broken');
});

test('stale lock recovery requires explicit confirmation and retains quarantine evidence', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-stale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  fs.writeFileSync(lockPath, JSON.stringify({
    version: 1,
    kind: 'runtime',
    nonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    startedAt: new Date().toISOString(),
    identity: {
      pid: 2147483000,
      startTime: '1',
      bootId: 'old-boot',
      pidNamespace: 'pid:[old]',
      host: 'old-host'
    }
  }) + '\n', { mode: 0o600 });
  const {
    inspectMaintenanceLock, recoverMaintenanceLock, RECOVERY_CONFIRMATION
  } = require('../../../../src/infrastructure/backup/maintenance-lock');
  assert.equal(inspectMaintenanceLock(lockPath).state, 'stale');
  assert.throws(() => recoverMaintenanceLock({ repoRoot: root, reason: 'operator review' }), {
    code: 'BACKUP_RECOVERY_CONFIRMATION_REQUIRED'
  });
  const result = recoverMaintenanceLock({
    repoRoot: root,
    confirmation: RECOVERY_CONFIRMATION,
    reason: 'stale process verified during maintenance'
  });
  assert.equal(result.recovered, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(result.quarantinePath), true);
  assert.equal(JSON.parse(fs.readFileSync(result.quarantinePath, 'utf8')).nonce,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
});

test('detects PID reuse from a mismatched process start identity', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-pid-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  const { processIdentity, inspectMaintenanceLock, recoverMaintenanceLock, RECOVERY_CONFIRMATION } =
    require('../../../../src/infrastructure/backup/maintenance-lock');
  const current = processIdentity();
  fs.writeFileSync(lockPath, JSON.stringify({
    version: 1,
    kind: 'runtime',
    nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    startedAt: new Date().toISOString(),
    identity: { ...current, startTime: current.startTime === '1' ? '2' : '1' }
  }) + '\n', { mode: 0o600 });
  assert.equal(inspectMaintenanceLock(lockPath).state, 'stale');
  const result = recoverMaintenanceLock({
    repoRoot: root,
    confirmation: RECOVERY_CONFIRMATION,
    reason: 'PID exists but process start identity differs'
  });
  assert.equal(result.recovered, true);
  assert.equal(fs.existsSync(result.quarantinePath), true);
});

test('simulated non-Linux startup warns without changing lock bytes or inode', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-nonlinux-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  fs.writeFileSync(lockPath, 'linux-lock-evidence', { mode: 0o600 });
  const before = readFileSnapshot(lockPath);
  const script = [
    "Object.defineProperty(process, 'platform', { value: 'darwin' });",
    "const { acquireMaintenanceLock } = require(process.argv[1]);",
    "acquireMaintenanceLock({ repoRoot: process.env.ORIENT_LOCK_ROOT, kind: 'runtime' });"
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script,
    path.resolve(__dirname, '../../../../src/infrastructure/backup/maintenance-lock.js')], {
    encoding: 'utf8',
    env: { ...process.env, ORIENT_LOCK_ROOT: root }
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /BACKUP_MAINTENANCE_LOCK_UNVERIFIED_NON_LINUX/);
  const after = readFileSnapshot(lockPath);
  assert.equal(after.stat.dev, before.stat.dev);
  assert.equal(after.stat.ino, before.stat.ino);
  assert.deepEqual(after.bytes, before.bytes);
});

test('maintenance export lock does not create missing source directories', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-no-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => acquireMaintenanceLock({ repoRoot: root, kind: 'maintenance' }), {
    code: 'BACKUP_SOURCE_MISSING'
  });
  assert.equal(fs.existsSync(path.join(root, 'data')), false);
});

test('boot mismatch is stale but PID namespace mismatch remains unverified', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-identity-mismatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  const {
    processIdentity, inspectMaintenanceLock, recoverMaintenanceLock, RECOVERY_CONFIRMATION
  } = require('../../../../src/infrastructure/backup/maintenance-lock');
  const current = processIdentity();
  const record = {
    version: 1, kind: 'runtime',
    nonce: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    startedAt: new Date().toISOString(),
    identity: current
  };
  fs.writeFileSync(lockPath, JSON.stringify({
    ...record, identity: { ...current, bootId: 'previous-boot-id' }
  }) + '\n', { mode: 0o600 });
  assert.equal(inspectMaintenanceLock(lockPath).state, 'stale');
  const recovered = recoverMaintenanceLock({
    repoRoot: root, confirmation: RECOVERY_CONFIRMATION,
    reason: 'the previous boot id does not match'
  });
  assert.equal(recovered.recovered, true);

  fs.writeFileSync(lockPath, JSON.stringify({
    ...record, nonce: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    identity: { ...current, pidNamespace: 'pid:[unverified-other-namespace]' }
  }) + '\n', { mode: 0o600 });
  assert.equal(inspectMaintenanceLock(lockPath).state, 'unknown');
  assert.throws(() => recoverMaintenanceLock({
    repoRoot: root, confirmation: RECOVERY_CONFIRMATION,
    reason: 'namespace identity is not verifiable'
  }), { code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED' });
  assert.equal(fs.existsSync(lockPath), true);
});

test('SIGKILL leaves a verifiable stale lock that is quarantined, not deleted', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-killed-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  const modulePath = path.resolve(__dirname, '../../../../src/infrastructure/backup/maintenance-lock.js');
  const child = spawnSync(process.execPath, ['-e', [
    "const { acquireMaintenanceLock } = require(process.argv[1]);",
    "acquireMaintenanceLock({ repoRoot: process.env.ORIENT_LOCK_ROOT, kind: 'runtime' });",
    "process.kill(process.pid, 'SIGKILL');"
  ].join('\n'), modulePath], {
    encoding: 'utf8',
    env: { ...process.env, ORIENT_LOCK_ROOT: root }
  });
  assert.equal(child.signal, 'SIGKILL');
  const lockPath = path.join(directory, '.orient-maintenance.lock');
  const { inspectMaintenanceLock, recoverMaintenanceLock, RECOVERY_CONFIRMATION } =
    require('../../../../src/infrastructure/backup/maintenance-lock');
  assert.equal(inspectMaintenanceLock(lockPath).state, 'stale');
  const result = recoverMaintenanceLock({
    repoRoot: root,
    confirmation: RECOVERY_CONFIRMATION,
    reason: 'previous owner process was terminated unexpectedly'
  });
  assert.equal(result.recovered, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(result.quarantinePath), true);
});

test('maintenance lock refuses a symlinked data/agent boundary without touching its target', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-parent-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const external = path.join(root, 'external-agent');
  fs.mkdirSync(data);
  fs.mkdirSync(external);
  const externalLock = path.join(external, '.orient-maintenance.lock');
  fs.writeFileSync(externalLock, 'external-evidence', { mode: 0o600 });
  fs.symlinkSync(external, path.join(data, 'agent'), 'dir');
  const before = readFileSnapshot(externalLock);
  const { validateLockDirectoryPath } = require('../../../../src/infrastructure/backup/maintenance-lock');
  assert.throws(() => validateLockDirectoryPath(root), { code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED' });
  assert.throws(() => acquireMaintenanceLock({ repoRoot: root, kind: 'runtime' }), {
    code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
  });
  const after = readFileSnapshot(externalLock);
  assert.equal(after.stat.dev, before.stat.dev);
  assert.equal(after.stat.ino, before.stat.ino);
  assert.deepEqual(after.bytes, before.bytes);
});

test('a broken recovery-claim symlink blocks lock acquisition', t => {
  if (process.platform !== 'linux') return t.skip('process identity is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lock-claim-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'data', 'agent');
  fs.mkdirSync(directory, { recursive: true });
  fs.symlinkSync(path.join(root, 'missing-claim-target'), path.join(directory, '.orient-maintenance.recovery-claim'));
  assert.throws(() => acquireMaintenanceLock({ repoRoot: root, kind: 'runtime' }), {
    code: 'BACKUP_MAINTENANCE_RECOVERY_IN_PROGRESS'
  });
  assert.equal(fs.existsSync(path.join(directory, '.orient-maintenance.lock')), false);
});
