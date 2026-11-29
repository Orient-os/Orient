#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function assertLinuxPlatform() {
  if (process.platform !== 'linux') {
    fail('BACKUP_PLATFORM_UNSUPPORTED', 'Maintenance operations are supported on Linux only; no files were read or changed.');
  }
}

function assertExportSupportedBeforeIo() {
  assertLinuxPlatform();
  const engine = process.env.ORIENT_PERSISTENCE || 'json';
  if (engine !== 'json') {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'User Data Export v1 supports JSON only. Current engine is ' + engine + '; no data files were read or changed.');
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect' && rest.length === 0) return { command };
  if (command === 'export' && rest.length === 1 && rest[0] && !rest[0].startsWith('--')) {
    return { command, destination: rest[0] };
  }
  if (command === 'maintenance-lock' && rest[0] === 'inspect' && rest.length === 1) {
    return { command: 'maintenance-lock-inspect' };
  }
  if (command === 'maintenance-lock' && rest[0] === 'recover') {
    const confirmationIndex = rest.indexOf('--confirm-recovery');
    const reasonIndex = rest.indexOf('--reason');
    if (confirmationIndex !== 1 || reasonIndex !== 3 ||
        !rest[2] || !rest[4] || rest.length !== 5) {
      fail('BACKUP_USAGE', 'Usage: orient-data maintenance-lock recover --confirm-recovery RECOVER-ORIENT-MAINTENANCE-LOCK --reason "reason"');
    }
    return { command: 'maintenance-lock-recover', confirmation: rest[2], reason: rest[4] };
  }
  fail('BACKUP_USAGE', [
    'Usage:',
    '  orient-data inspect',
    '  orient-data export <archive-file>',
    '  orient-data maintenance-lock inspect',
    '  orient-data maintenance-lock recover --confirm-recovery RECOVER-ORIENT-MAINTENANCE-LOCK --reason "reason"'
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.command === 'inspect') {
    const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
    const ownerDataRoot = resolveOwnerDataRoot({ repoRoot });
    process.stdout.write(JSON.stringify({
      repositoryRoot: repoRoot,
      memoryRoot: path.join(repoRoot, 'data'),
      ownerDataRoot,
      persistence: process.env.ORIENT_PERSISTENCE || 'json',
      platform: process.platform
    }, null, 2) + '\n');
    return;
  }
  if (args.command === 'maintenance-lock-inspect') {
    assertLinuxPlatform();
    const { inspectMaintenanceLock, validateLockDirectoryPath, LOCK_NAME, CLAIM_NAME } = require('../src/infrastructure/backup/maintenance-lock');
    const directory = validateLockDirectoryPath(repoRoot);
    const lockPath = path.join(directory, LOCK_NAME);
    process.stdout.write(JSON.stringify({
      path: lockPath,
      ...inspectMaintenanceLock(lockPath),
      recoveryClaimPresent: (() => {
        try { fs.lstatSync(path.join(directory, CLAIM_NAME)); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      })()
    }, null, 2) + '\n');
    return;
  }
  if (args.command === 'maintenance-lock-recover') {
    assertLinuxPlatform();
    const { recoverMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
    const result = recoverMaintenanceLock({
      repoRoot,
      confirmation: args.confirmation,
      reason: args.reason
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }

  // These guards deliberately precede all filesystem access and source loading.
  assertExportSupportedBeforeIo();
  const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
  const ownerDataRoot = resolveOwnerDataRoot({ repoRoot });
  const { assertDataRootLayout, assertArchiveDestination } = require('../src/infrastructure/backup/data-export-service');
  assertDataRootLayout(repoRoot, ownerDataRoot);
  const destination = path.resolve(args.destination);
  assertArchiveDestination({ repoRoot, ownerDataRoot, destination });
  const { acquireMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
  const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
  try {
    const config = require('../src/core/config');
    const { makeArchive } = require('../src/infrastructure/backup/data-export-service');
    const result = makeArchive({
      repoRoot,
      ownerDataRoot,
      tenantId: config.defaultTenantId,
      appVersion: config.version,
      destination
    });
    process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + '\n');
  } finally {
    lock.release();
  }
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    process.stderr.write('orient-data: [' + (error.code || 'BACKUP_FAILED') + '] ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs, assertLinuxPlatform, assertExportSupportedBeforeIo };
