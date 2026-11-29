'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { assertDataRootLayout } = require('../../../../src/infrastructure/backup/data-export-service');
const { resolveOwnerDataRoot } = require('../../../../src/core/config/owner-data-root');

test('uses repository-root default and accepts only absolute overrides', () => {
  const root = path.resolve('/tmp/orient-project');
  assert.equal(resolveOwnerDataRoot({ repoRoot: root, configuredPath: '' }), path.join(root, '.orient-data'));
  assert.equal(resolveOwnerDataRoot({ repoRoot: root, configuredPath: '/var/lib/orient-owner' }), '/var/lib/orient-owner');
  assert.throws(() => resolveOwnerDataRoot({ repoRoot: root, configuredPath: 'relative/owner-data' }), {
    code: 'BACKUP_DATA_ROOT_RELATIVE'
  });
});

test('validates separate data roots without creating them and rejects overlap/symlinks', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-data-roots-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'repo');
  const data = path.join(root, 'data');
  const owner = path.join(root, '.orient-data');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(owner, { recursive: true });
  assert.deepEqual(assertDataRootLayout(root, owner), {
    dataRoot: data,
    ownerDataRoot: owner
  });
  assert.throws(() => assertDataRootLayout(root, path.join(data, 'nested-owner')), {
    code: 'BACKUP_DATA_ROOT_INVALID'
  });
  const symlink = path.join(temporary, 'owner-link');
  fs.symlinkSync(owner, symlink);
  assert.throws(() => assertDataRootLayout(root, symlink), {
    code: 'BACKUP_SOURCE_UNSAFE'
  });
  assert.equal(fs.existsSync(path.join(data, 'agent')), false);
});

test('rejects data roots on different filesystems when a second mount is available', t => {
  if (process.platform !== 'linux' || !fs.existsSync('/dev/shm')) {
    return t.skip('a separate Linux tmpfs mount is unavailable');
  }
  const repoParent = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-root-local-'));
  let ownerParent;
  try {
    ownerParent = fs.mkdtempSync(path.join('/dev/shm', 'orient-root-tmpfs-'));
  } catch {
    fs.rmSync(repoParent, { recursive: true, force: true });
    return t.skip('the /dev/shm mount is not writable');
  }
  t.after(() => {
    fs.rmSync(repoParent, { recursive: true, force: true });
    fs.rmSync(ownerParent, { recursive: true, force: true });
  });
  const root = path.join(repoParent, 'repo');
  const owner = path.join(ownerParent, 'owner');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(owner, { recursive: true });
  if (fs.statSync(root).dev === fs.statSync(owner).dev) {
    return t.skip('the available paths resolve to the same device');
  }
  assert.throws(() => assertDataRootLayout(root, owner), {
    code: 'BACKUP_FILESYSTEM_LAYOUT_UNSUPPORTED'
  });
});
