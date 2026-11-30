'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectRestorePlatform } = require('../../../../src/infrastructure/backup/restore-platform-guard');

function fixture(t, options = {}) {
  const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-restore-platform-'));
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  const proc = path.join(rootPath, 'proc');
  for (const relative of ['sys/kernel', 'self', '1']) fs.mkdirSync(path.join(proc, relative), { recursive: true });
  const release = '6.8.0-orient-test';
  fs.writeFileSync(path.join(proc, 'sys/kernel/ostype'), 'Linux\n');
  fs.writeFileSync(path.join(proc, 'version'), 'Linux version ' + release + ' (builder@host) #1 SMP\n');
  const mount = '1 0 0:1 / / rw,relatime - overlay overlay rw\n';
  fs.writeFileSync(path.join(proc, 'self/mountinfo'), options.selfMountinfo || mount);
  fs.writeFileSync(path.join(proc, '1/mountinfo'), options.initMountinfo || mount);
  return { rootPath, release };
}

test('accepts the actual Linux CI host when its kernel and proc evidence are consistent', t => {
  if (process.platform !== 'linux') return t.skip('native Linux runtime detection is exercised on Linux CI');
  const result = inspectRestorePlatform();
  assert.equal(result.supported, true, result.reason);
});

test('accepts a consistent native Linux kernel and proc fixture', t => {
  const state = fixture(t);
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.deepEqual(result, { supported: true, reason: 'linux-kernel-and-proc-evidence-consistent' });
});

test('rejects Termux environment and filesystem indicators', t => {
  const state = fixture(t);
  const result = inspectRestorePlatform({
    platform: 'linux', env: { PREFIX: '/data/data/com.termux/files/usr' },
    rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'termux-prefix-marker');
});

test('rejects proot evidence in proc mount metadata', t => {
  const state = fixture(t, {
    selfMountinfo: '1 0 0:1 / / rw - fuse.proot /tmp/proot-root rw\n'
  });
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'android-termux-or-proot-proc-marker');
});

test('rejects ambiguous runtimes when required proc metadata is unavailable', t => {
  const state = fixture(t);
  fs.unlinkSync(path.join(state.rootPath, 'proc/1/mountinfo'));
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'proc-metadata-missing-or-unsafe');
});

test('rejects inconsistent kernel and proc release evidence', t => {
  const state = fixture(t);
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: 'different-release'
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'kernel-metadata-inconsistent');
});

test('rejects mount namespaces without an explicit root mount entry', t => {
  const state = fixture(t, {
    selfMountinfo: '1 0 0:1 / /workspace rw - overlay overlay rw\\n',
    initMountinfo: '1 0 0:1 / /workspace rw - overlay overlay rw\\n'
  });
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.deepEqual(result, { supported: false, reason: 'proc-mount-namespace-ambiguous' });
});

test('rejects Android filesystem markers even when environment markers are absent', t => {
  const state = fixture(t);
  fs.mkdirSync(path.join(state.rootPath, 'data/data/com.termux'), { recursive: true });
  const result = inspectRestorePlatform({
    platform: 'linux', env: {}, rootPath: state.rootPath, kernelRelease: state.release
  });
  assert.deepEqual(result, { supported: false, reason: 'android-or-proot-filesystem-marker' });
});
