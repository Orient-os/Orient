#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assertRestorePlatformSupported } = require('../src/infrastructure/backup/restore-platform-guard');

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

function assertNoPendingDeletion() {
  try {
    fs.lstatSync(path.join(repoRoot, 'data', 'agent', 'deletion-journal.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  fail('DATA_DELETE_RESUME_REQUIRED', 'Resume the pending deletion or use orient-data delete abort --confirm ABORT:DELETE before other maintenance operations');
}

function assertExportSupportedBeforeIo() {
  assertLinuxPlatform();
  const engine = process.env.ORIENT_PERSISTENCE || 'json';
  if (engine !== 'json' && engine !== 'sqlite') {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'User Data Export v1 supports JSON and SQLite only. Current engine is ' + engine + '; no data files were read or changed.');
  }
}

function assertRestoreSupportedBeforeIo() {
  // Conservative checks across environment markers, kernel, procfs, and filesystem paths.
  // These checks improve detection; they are not proof against spoofing.
  assertRestorePlatformSupported();
  const engine = process.env.ORIENT_PERSISTENCE || 'json';
  if (engine !== 'json' && engine !== 'sqlite') {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'User Data Restore v1 supports JSON and SQLite only. Current engine is ' + engine + '; no data files were read or changed.');
  }
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    fail('BACKUP_OWNER_PASSWORD_TTY_REQUIRED',
      'Restore requires an interactive TTY for hidden owner-password entry; no files were read or changed.');
  }
}

function readHiddenPassword() {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    const previousRaw = Boolean(input.isRaw);
    let answer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      input.removeListener('data', onData);
      try { input.setRawMode(previousRaw); } catch {}
      input.pause();
      process.stderr.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const onData = chunk => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003' || character === '\u0004') {
          return finish(Object.assign(new Error('Owner password entry cancelled'), { code: 'BACKUP_RESTORE_CANCELLED' }));
        }
        if (character === '\r' || character === '\n') return finish(null, answer);
        if (character === '\u007f' || character === '\b') {
          answer = answer.slice(0, -1);
          continue;
        }
        if (character >= ' ' && character !== '\u007f') {
          if (answer.length >= 1024) {
            return finish(Object.assign(new Error('Owner password exceeds the 1024-character limit'), {
              code: 'BACKUP_OWNER_PASSWORD_INVALID'
            }));
          }
          answer += character;
        }
      }
    };
    process.stderr.write('Current owner password (input hidden): ');
    try {
      input.setRawMode(true);
      input.resume();
      input.on('data', onData);
    } catch (error) {
      finish(error);
    }
  });
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === 'memory-journal' && rest[0] === 'recover') {
    const confirmationIndex = rest.indexOf('--confirm-recovery');
    const reasonIndex = rest.indexOf('--reason');
    if (confirmationIndex !== 1 || reasonIndex !== 3 || rest.length !== 5 ||
        !rest[2] || !rest[4] || !rest[4].trim() || rest[4].length > 1024) {
      fail('BACKUP_USAGE',
        'Usage: orient-data memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL --reason "reason"');
    }
    if (rest[2] !== 'RECOVER-ORIENT-MEMORY-JOURNAL') {
      fail('BACKUP_MEMORY_JOURNAL_CONFIRMATION_INVALID',
        'The recovery confirmation token is incorrect; no files were read or changed.');
    }
    return { command: 'memory-journal-recover', confirmation: rest[2], reason: rest[4] };
  }
  if (command === 'inspect' && rest.length === 0) return { command };
  if (command === 'delete') {
    const [mode, ...options] = rest;
    if (mode === 'abort' && options.length === 2 && options[0] === '--confirm' && options[1]) {
      return { command: 'delete-abort', confirmation: options[1] };
    }
    const selective = options[0] === '--tenant';
    const width = selective ? 2 : 1;
    const tenantId = options[1];
    if ((mode === 'inspect' || mode === 'apply') &&
        (options[0] === '--all' || (selective && typeof tenantId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(tenantId)))) {
      const scope = selective ? { kind: 'tenant', tenantId } : { kind: 'all' };
      const flags = options.slice(width);
      if (mode === 'inspect' && flags.length === 0) return { command: 'delete-inspect', scope };
      if (mode === 'apply' && flags[0] === '--confirm' && flags[1] &&
          (flags.length === 2 || (flags.length === 3 && flags[2] === '--resume'))) {
        return { command: 'delete-apply', scope, confirmation: flags[1], resume: flags.length === 3 };
      }
    }
    fail('BACKUP_USAGE', 'Usage: orient-data delete inspect (--all | --tenant <id>) or orient-data delete apply (--all | --tenant <id>) --confirm <DELETE:ALL|DELETE:tenant-id> [--resume] or orient-data delete abort --confirm ABORT:DELETE');
  }
  if (command === 'reassign' && rest.length === 8 &&
      rest[0] && rest[1] && rest[2] && rest[3] && rest[4] === '--confirm' &&
      rest[5] && rest[6] === '--reason' && rest[7]) {
    return {
      command: 'json-reassign',
      kind: rest[0],
      filePath: rest[1],
      recordId: rest[2],
      targetUserId: rest[3],
      confirmation: rest[5],
      reason: rest[7]
    };
  }
  if (command === 'restore' && rest[0] === 'recover-orphan-temp') {
    const confirmationIndex = rest.indexOf('--confirm-recovery');
    const reasonIndex = rest.indexOf('--reason');
    if (confirmationIndex !== 1 || reasonIndex !== 3 || rest.length !== 5 ||
        !rest[2] || !rest[4] || !rest[4].trim() || rest[4].length > 1024) {
      fail('BACKUP_USAGE',
        'Usage: orient-data restore recover-orphan-temp --confirm-recovery RECOVER-ORIENT-RESTORE-ORPHAN --reason "reason"');
    }
    if (rest[2] !== 'RECOVER-ORIENT-RESTORE-ORPHAN') {
      fail('BACKUP_RESTORE_ORPHAN_CONFIRMATION_INVALID',
        'The orphan restore-temp recovery confirmation token is incorrect; no files were read or changed.');
    }
    return { command: 'restore-orphan-recover', confirmation: rest[2], reason: rest[4] };
  }
  if (command === 'restore' && rest[0] === 'inspect') {
    if (rest.length === 2 && rest[1] === '--json') return { command: 'restore-inspect' };
    fail('BACKUP_USAGE', 'Usage: orient-data restore inspect --json');
  }
  if (command === 'restore' && rest.length === 1 && rest[0] && !rest[0].startsWith('--')) {
    return { command, archive: rest[0] };
  }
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
    '  orient-data delete inspect (--all | --tenant <id>)  (read-only store inventory)',
    '  orient-data delete apply (--all | --tenant <id>) --confirm <DELETE:ALL|DELETE:tenant-id> [--resume]',
    '  orient-data delete abort --confirm ABORT:DELETE',
    '  orient-data reassign <executions|events|approvals|checkpoints> <absolute-json-file> <record-id> <user-id> --confirm REASSIGN:<record-id>:<user-id> --reason "reason"',
    '  orient-data export <archive-file>',
    '  orient-data restore <archive-file>  (Linux only; requires an interactive owner-password prompt)',
    '  orient-data restore inspect --json  (read-only recovery journal inspection)',
    '  orient-data restore recover-orphan-temp --confirm-recovery RECOVER-ORIENT-RESTORE-ORPHAN --reason "reason"',
    '  orient-data maintenance-lock inspect',
    '  orient-data maintenance-lock recover --confirm-recovery RECOVER-ORIENT-MAINTENANCE-LOCK --reason "reason"',
    '  orient-data memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL --reason "reason"'
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.command === 'delete-inspect') {
    const deletionInventory = require('../src/infrastructure/data-maintenance/deletion-inventory');
    const report = deletionInventory(process.env.ORIENT_PERSISTENCE || 'json', args.scope);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  if (args.command === 'delete-apply' || args.command === 'delete-abort') {
    if (process.platform !== 'linux') {
      fail('DATA_DELETE_PLATFORM_UNSUPPORTED', 'User-data deletion is Linux-only. No deletion or recovery command is available on Windows or macOS.');
    }
    const abort = args.command === 'delete-abort';
    const expected = abort ? 'ABORT:DELETE' : (args.scope.kind === 'all' ? 'DELETE:ALL' : 'DELETE:' + args.scope.tenantId);
    if (args.confirmation !== expected) {
      fail(abort ? 'DATA_DELETE_ABORT_CONFIRMATION_REQUIRED' : 'DATA_DELETE_CONFIRMATION_REQUIRED',
        'The confirmation must match the requested deletion operation');
    }
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
      fail('DATA_DELETE_OWNER_PASSWORD_TTY_REQUIRED', 'Deletion maintenance requires interactive owner authentication');
    }
    return readHiddenPassword().then(async password => {
      const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
      const config = require('../src/core/config');
      const { abortUserDataDeletion, deleteUserData } = require('../src/infrastructure/data-maintenance/user-data-deletion');
      const operation = abort ? abortUserDataDeletion : deleteUserData;
      try {
        const result = await operation({
          repoRoot, config, ownerDataRoot: resolveOwnerDataRoot({ repoRoot }),
          scope: args.scope, confirmation: args.confirmation, resume: args.resume, password
        });
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } catch (error) {
        if (error.code === 'DATA_DELETE_PLAN_DIVERGED') {
          error.message += '. To abandon the pending plan, run orient-data delete abort --confirm ABORT:DELETE';
        }
        throw error;
      }
    });
  }
  if (['restore', 'restore-orphan-recover', 'json-reassign', 'memory-journal-recover', 'export'].includes(args.command)) {
    assertNoPendingDeletion();
  }
  if (args.command === 'json-reassign') {
    const { acquireMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
    const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
    try {
      assertNoPendingDeletion();
      const { reassignJsonRecord } = require('../src/infrastructure/persistence/json/json-user-reassignment');
      const result = reassignJsonRecord(args);
      process.stdout.write(JSON.stringify({ ok: true, record: result }, null, 2) + '\n');
    } finally { lock.release(); }
    return;
  }
  if (args.command === 'memory-journal-recover') {
    assertLinuxPlatform();
    const engine = process.env.ORIENT_PERSISTENCE || 'json';
    if (engine !== 'json') {
      fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
        'Memory journal recovery supports JSON persistence only; no data files were changed.');
    }
    const config = require('../src/core/config');
    const MemoryTransactionCoordinator = require('../src/infrastructure/memory/memory-transaction-coordinator');
    const { acquireMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
    const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
    try {
      assertNoPendingDeletion();
      const coordinator = new MemoryTransactionCoordinator({
        memoryFile: config.dataFile,
        auditFile: path.join(config.agentDataDirectory, 'memory-audit.json'),
        journalFile: path.join(config.agentDataDirectory, 'memory-transaction-journal.json')
      });
      const result = coordinator.recover({
        maxJournalBytes: 256 * MemoryTransactionCoordinator.MAX_JOURNAL_BYTES
      });
      process.stdout.write(JSON.stringify({ ok: true, ...result, reason: args.reason }, null, 2) + '\n');
    } finally { lock.release(); }
    return;
  }
  if (args.command === 'restore-orphan-recover') {
    // Platform, storage-engine, and pending-deletion checks precede all filesystem access.
    assertRestorePlatformSupported();
    const engine = process.env.ORIENT_PERSISTENCE || 'json';
    // An explicit local-file quarantine is engine-independent; this is not database restore.
    if (!['json', 'sqlite', 'postgres'].includes(engine)) {
      fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
        'Orphan restore-temp quarantine supports JSON, SQLite and PostgreSQL only. Current engine is ' + engine + '; no data files were read or changed.');
    }
    const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
    const ownerDataRoot = resolveOwnerDataRoot({ repoRoot });
    const config = require('../src/core/config');
    const { assertDataRootLayout } = require('../src/infrastructure/backup/data-export-service');
    assertDataRootLayout(repoRoot, ownerDataRoot);
    const { acquireMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
    const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
    try {
      assertNoPendingDeletion();
      const { recoverOrphanRestoreTemp } = require('../src/infrastructure/backup/restore-orphan-temp');
      const result = recoverOrphanRestoreTemp({
        repoRoot,
        ownerDataRoot,
        dataFile: config.dataFile,
        agentDataDirectory: config.agentDataDirectory,
        tenantId: config.defaultTenantId,
        storageEngine: engine,
        databaseFile: config.databaseFile,
        confirmation: args.confirmation,
        reason: args.reason
      });
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } finally {
      lock.release();
    }
    return;
  }
  if (args.command === 'restore-inspect') {
    const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
    const ownerDataRoot = resolveOwnerDataRoot({ repoRoot });
    const config = require('../src/core/config');
    const { inspectRecoveryJournals } = require('../src/infrastructure/backup/startup-recovery-gate');
    const inspection = inspectRecoveryJournals({ repoRoot, config, ownerDataRoot });
    if (inspection.journals.restore.present) {
      try {
        const { inspectRestoreJournal } = require('../src/infrastructure/backup/data-restore-service');
        inspection.journals.restore.details = inspectRestoreJournal({
          repoRoot, ownerDataRoot, dataFile: config.dataFile,
          agentDataDirectory: config.agentDataDirectory,
          tenantId: config.defaultTenantId,
          storageEngine: config.persistenceMode,
          databaseFile: config.databaseFile
        });
        inspection.journals.restore.valid = true;
      } catch (error) {
        inspection.journals.restore.valid = false;
        inspection.journals.restore.errorCode = error.code || 'BACKUP_RESTORE_JOURNAL_INVALID';
      }
    }
    process.stdout.write(JSON.stringify({
      repositoryRoot: repoRoot,
      ownerDataRoot,
      persistenceMode: config.persistenceMode,
      ...inspection
    }, null, 2) + '\n');
    return;
  }
  if (args.command === 'restore') {
    // Platform, storage-engine, and TTY checks precede all filesystem access.
    assertRestoreSupportedBeforeIo();
    return readHiddenPassword().then(password => {
      if (!password) fail('BACKUP_OWNER_PASSWORD_INVALID', 'Owner password cannot be empty');
      const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
      const ownerDataRoot = resolveOwnerDataRoot({ repoRoot });
      const config = require('../src/core/config');
      const { assertDataRootLayout } = require('../src/infrastructure/backup/data-export-service');
      assertDataRootLayout(repoRoot, ownerDataRoot);
      const { acquireMaintenanceLock } = require('../src/infrastructure/backup/maintenance-lock');
      const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
      try {
        const { runStartupRecoveryGate } = require('../src/infrastructure/backup/startup-recovery-gate');
        runStartupRecoveryGate({
          repoRoot, config, ownerDataRoot, persistenceMode: config.persistenceMode
        });
        const { restoreArchive } = require('../src/infrastructure/backup/data-restore-service');
        const result = restoreArchive({
          repoRoot, ownerDataRoot,
          dataFile: config.dataFile,
          agentDataDirectory: config.agentDataDirectory,
          tenantId: config.defaultTenantId,
          archivePath: args.archive,
          password,
          storageEngine: config.persistenceMode,
          databaseFile: config.databaseFile
        });
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } finally {
        lock.release();
      }
    });
  }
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
    assertNoPendingDeletion();
    const config = require('../src/core/config');
    const { makeArchive } = require('../src/infrastructure/backup/data-export-service');
    const result = makeArchive({
      repoRoot,
      ownerDataRoot,
      tenantId: config.defaultTenantId,
      appVersion: config.version,
      destination,
      storageEngine: config.persistenceMode,
      databaseFile: config.databaseFile
    });
    process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + '\n');
  } finally {
    lock.release();
  }
}

if (require.main === module) {
  const reportError = error => {
    process.stderr.write('orient-data: [' + (error.code || 'BACKUP_FAILED') + '] ' + error.message + '\n');
    process.exitCode = 1;
  };
  try {
    const result = main();
    if (result && typeof result.then === 'function') result.catch(reportError);
  } catch (error) {
    reportError(error);
  }
}

module.exports = {
  main, parseArgs, assertLinuxPlatform, assertExportSupportedBeforeIo,
  assertRestoreSupportedBeforeIo, readHiddenPassword
};
