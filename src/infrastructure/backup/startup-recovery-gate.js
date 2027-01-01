'use strict';

const fs = require('node:fs');
const path = require('node:path');
const MemoryTransactionCoordinator = require('../memory/memory-transaction-coordinator');
const { inspectOrphanRestoreTemps } = require('./restore-orphan-temp');

const MAX_JOURNAL_BYTES = MemoryTransactionCoordinator.MAX_JOURNAL_BYTES;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function failOversizedJournal(filePath) {
  const isMemoryJournal = path.basename(filePath) === 'memory-transaction-journal.json';
  const instruction = isMemoryJournal
    ? 'Preserve a complete copy of the data directory, then run orient-data memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL --reason "..." to recover a legacy journal.'
    : 'Preserve a complete copy of the data directory and run orient-data restore inspect --json before taking recovery action.';
  fail('BACKUP_RECOVERY_JOURNAL_TOO_LARGE',
    'A recovery journal exceeds the startup limit of ' + MAX_JOURNAL_BYTES + ' bytes. ' + instruction + ' No files were changed: ' + filePath);
}

function inspectJournalFile(filePath, expectedStat = null) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ENOENT' && !expectedStat) return { present: false, path: filePath };
    if (error.code === 'ENOENT') {
      fail('BACKUP_RECOVERY_JOURNAL_CHANGED', 'A recovery journal disappeared during the startup snapshot: ' + filePath);
    }
    if (['ELOOP', 'EMLINK', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
      fail('BACKUP_RECOVERY_JOURNAL_UNSAFE', 'A recovery journal path is unsafe or cannot be opened safely: ' + filePath);
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      fail('BACKUP_RECOVERY_JOURNAL_UNSAFE', 'A recovery journal failed ownership or file type verification: ' + filePath);
    }
    if (expectedStat && (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino ||
        stat.size !== expectedStat.size || stat.mtimeMs !== expectedStat.mtimeMs ||
        stat.ctimeMs !== expectedStat.ctimeMs)) {
      fail('BACKUP_RECOVERY_JOURNAL_CHANGED', 'A recovery journal changed during the startup snapshot: ' + filePath);
    }
    if (stat.size > MAX_JOURNAL_BYTES) failOversizedJournal(filePath);
    let pathStat;
    try { pathStat = fs.lstatSync(filePath); }
    catch (error) {
      if (error.code === 'ENOENT') {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED', 'A recovery journal disappeared while it was being inspected: ' + filePath);
      }
      throw error;
    }
    if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino ||
        pathStat.size !== stat.size || pathStat.mtimeMs !== stat.mtimeMs ||
        pathStat.ctimeMs !== stat.ctimeMs) {
      fail('BACKUP_RECOVERY_JOURNAL_CHANGED', 'A recovery journal changed while it was being inspected: ' + filePath);
    }
    return { present: true, path: filePath, stat };
  } finally { fs.closeSync(descriptor); }
}

function rejectOrphanJournalTemps(agentDataDirectory) {
  const prefix = '.restore-journal.';
  // Distinguish a fresh, absent directory from an existing path whose
  // enumeration fails (including a dangling link or a disappearing directory).
  let absentBeforeRead = false;
  try { fs.lstatSync(agentDataDirectory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    absentBeforeRead = true;
  }
  let names;
  try { names = fs.readdirSync(agentDataDirectory); }
  catch (error) {
    if (error.code !== 'ENOENT' || !absentBeforeRead) throw error;
    // Confirm the missing path leads to a real existing directory, not a
    // dangling link in the path. Do not create a directory or recover/delete.
    let current = agentDataDirectory;
    while (true) {
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      if (stat) {
        if (current !== agentDataDirectory && stat.isDirectory() && !stat.isSymbolicLink()) return 0;
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const filePath = path.join(agentDataDirectory, name);
    if (!name.endsWith('.tmp')) {
      fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'An unexpected restore-journal artifact blocks startup: ' + filePath);
    }
    const match = /^\.restore-journal\.([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(\d+)\.tmp$/i.exec(name);
    if (!match) {
      fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'An unrecognized restore-journal temporary file blocks startup: ' + filePath);
    }
    // No active journal exists at this point, so no restoreId can authorize deletion.
    fail('BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED', 'A restore-journal temporary has no validated active restore record and was preserved: ' + filePath);
  }
  return 0;
}

function describeJournalPaths({ restoreJournalPath, memoryJournalPath, repoRoot, ownerDataRoot }) {
  return [
    'Restore journal: ' + restoreJournalPath,
    'Memory transaction journal: ' + memoryJournalPath,
    'config.dataFile default: ' + path.join(repoRoot, 'data', 'memories.json'),
    'config.agentDataDirectory default: ' + path.join(repoRoot, 'data', 'agent'),
    'resolveOwnerDataRoot({ repoRoot }): ' +
      (process.env.ORIENT_DATA_DIR ? path.resolve(ownerDataRoot) : path.join(repoRoot, '.orient-data')),
    'Actual owner data root: ' + path.resolve(ownerDataRoot)
  ].join('\n');
}

function inspectRecoveryJournals({ repoRoot, config, ownerDataRoot }) {
  if (!config || !path.isAbsolute(repoRoot) || !path.isAbsolute(ownerDataRoot) ||
      !path.isAbsolute(config.dataFile) || !path.isAbsolute(config.agentDataDirectory)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Recovery inspection requires absolute repository and data paths');
  }
  const restoreJournalPath = path.join(config.agentDataDirectory, 'restore-journal.json');
  const memoryJournalPath = path.join(config.agentDataDirectory, 'memory-transaction-journal.json');
  const statIfPresent = filePath => {
    try { return fs.lstatSync(filePath); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  // Observe both names before opening either one so a corrupt pair is still reported as a conflict.
  const restoreSnapshot = statIfPresent(restoreJournalPath);
  const memorySnapshot = statIfPresent(memoryJournalPath);
  const restorePresent = restoreSnapshot !== null;
  const memoryPresent = memorySnapshot !== null;
  const paths = { restore: restoreJournalPath, memory: memoryJournalPath };
  const details = describeJournalPaths({ restoreJournalPath, memoryJournalPath, repoRoot, ownerDataRoot });
  const readJournalMetadata = (filePath, snapshot) => {
    if (!snapshot) return { present: false, path: filePath };
    let descriptor;
    try {
      descriptor = fs.openSync(filePath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        fail('BACKUP_RECOVERY_JOURNAL_UNSAFE',
          'The memory transaction journal failed ownership or file type verification: ' + filePath);
      }
      if (stat.dev !== snapshot.dev || stat.ino !== snapshot.ino ||
          stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs ||
          stat.ctimeMs !== snapshot.ctimeMs) {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
          'The memory transaction journal changed during read-only inspection: ' + filePath);
      }
      if (stat.size > MAX_JOURNAL_BYTES) failOversizedJournal(filePath);
      const bytes = fs.readFileSync(descriptor);
      const after = fs.fstatSync(descriptor);
      if (after.dev !== stat.dev || after.ino !== stat.ino ||
          after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs || bytes.length !== stat.size) {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
          'The memory transaction journal changed during read-only inspection: ' + filePath);
      }
      let pathStat;
      try { pathStat = fs.lstatSync(filePath); }
      catch (error) {
        if (error.code === 'ENOENT') {
          fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
            'The memory transaction journal disappeared during read-only inspection: ' + filePath);
        }
        throw error;
      }
      if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino ||
          pathStat.size !== stat.size || pathStat.mtimeMs !== stat.mtimeMs ||
          pathStat.ctimeMs !== stat.ctimeMs) {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
          'The memory transaction journal path changed during read-only inspection: ' + filePath);
      }
      let parsed;
      try { parsed = JSON.parse(bytes.toString('utf8')); }
      catch {
        return { present: true, path: filePath, size: stat.size,
          mode: stat.mode & 0o7777, parsed: false,
          schema: null, checksum: null, errorCode: 'BACKUP_RECOVERY_JOURNAL_INVALID' };
      }
      const schema = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? {
            version: parsed.version ?? null,
            phase: parsed.phase ?? null,
            id: parsed.id ?? null,
            createdAt: parsed.createdAt ?? null,
            snapshotCount: Array.isArray(parsed.snapshots) ? parsed.snapshots.length : null,
            fields: Object.keys(parsed).sort()
          }
        : null;
      return {
        present: true, path: filePath, size: stat.size, mode: stat.mode & 0o7777,
        schema,
        checksum: parsed && typeof parsed.checksum === 'string' ? parsed.checksum : null,
        parsed: Boolean(schema)
      };
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  };
  const restore = restorePresent
    ? inspectJournalFile(restoreJournalPath, restoreSnapshot)
    : { present: false, path: restoreJournalPath };
  const memory = readJournalMetadata(memoryJournalPath, memorySnapshot);
  const orphanTemps = inspectOrphanRestoreTemps(config.agentDataDirectory);
  if (restorePresent && memoryPresent) {
    return {
      status: 'conflict',
      conflict: true,
      paths,
      journals: {
        restore: { present: true, path: restoreJournalPath,
          size: restoreSnapshot.size, mode: restoreSnapshot.mode & 0o7777 },
        memory
      },
      orphanTemps,
      diagnostics: details
    };
  }
  return {
    status: restore.present ? 'restore-recovery-required' :
      memory.present ? 'memory-recovery-required' :
      orphanTemps.present ? 'restore-orphan-temp-recovery-required' : 'clear',
    conflict: false,
    paths,
    journals: {
      restore: restore.present ? { present: true, size: restore.stat.size, mode: restore.stat.mode & 0o7777 } : { present: false },
      memory
    },
    orphanTemps,
    diagnostics: details
  };
}

function runStartupRecoveryGate({
  repoRoot, config, ownerDataRoot, persistenceMode = config?.persistenceMode || 'json'
}) {
  if (!config || !path.isAbsolute(repoRoot) || !path.isAbsolute(ownerDataRoot) ||
      !path.isAbsolute(config.dataFile) || !path.isAbsolute(config.agentDataDirectory)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Startup recovery requires absolute repository and data paths');
  }

  const restoreJournalPath = path.join(config.agentDataDirectory, 'restore-journal.json');
  const memoryJournalPath = path.join(config.agentDataDirectory, 'memory-transaction-journal.json');
  const statWithoutFollowing = filePath => {
    try { return fs.lstatSync(filePath); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  if (statWithoutFollowing(path.join(config.agentDataDirectory, 'deletion-journal.json'))) {
    fail('DATA_DELETE_RESUME_REQUIRED', 'A user-data deletion is pending. Resume it or use orient-data delete abort --confirm ABORT:DELETE before starting ORIENT.');
  }
  const restoreSnapshot = statWithoutFollowing(restoreJournalPath);
  const memorySnapshot = statWithoutFollowing(memoryJournalPath);
  const restorePresent = restoreSnapshot !== null;
  const memoryPresent = memorySnapshot !== null;
  const details = describeJournalPaths({
    restoreJournalPath, memoryJournalPath, repoRoot, ownerDataRoot
  });

  // Presence is checked for both paths before parsing or validating either journal.
  // Even an empty or corrupt journal therefore participates in the conflict decision.
  if (restorePresent && memoryPresent) {
    fail('BACKUP_RECOVERY_JOURNALS_CONFLICT',
      'تعذر تشغيل ORIENT بأمان: يوجد سجل استعادة وسجل معاملة ذاكرة في الوقت نفسه. لم تُعدّل أي بيانات. أوقف كل عمليات ORIENT، واحتفظ بنسخة كاملة من مجلد البيانات الذي يحتوي `config.dataFile` ومجلد `config.agentDataDirectory` وجذر المالك المحدد بواسطة `resolveOwnerDataRoot({ repoRoot })`، مع ملفي السجل وكل أدلة الاستعادة. هذه أسماء رمزية في المواصفة وليست أسماء مجلدات حرفية: في الإعداد الافتراضي الحالي يحل `config.dataFile` إلى `data/memories.json` داخل جذر المستودع، و`config.agentDataDirectory` إلى `data/agent` داخل جذر المستودع، و`resolveOwnerDataRoot({ repoRoot })` إلى قيمة `ORIENT_DATA_DIR` إذا ضُبطت كمسار مطلق، وإلا إلى `.orient-data` داخل جذر المستودع. عند ضبط `ORIENT_DATA_DIR`، اذكر مساره الفعلي عند حفظ النسخة؛ لا تستبدله بمسار افتراضي. لا تحذف أو تعِد تسمية أي سجل. بعد إيقاف العمليات، شغّل `orient-data restore inspect --json` للقراءة فقط واحفظ الناتج مع الأدلة. لا تستخدم `maintenance-lock recover` لحل هذا التعارض. يلزم فحص السجلين معًا وإجراء recovery موثق قبل استئناف التشغيل.\n' + details);
  }

  const restoreJournal = restorePresent
    ? inspectJournalFile(restoreJournalPath, restoreSnapshot)
    : { present: false, path: restoreJournalPath };
  const memoryJournal = memoryPresent
    ? inspectJournalFile(memoryJournalPath, memorySnapshot)
    : { present: false, path: memoryJournalPath };

  if (persistenceMode === 'sqlite') {
    let restoredRecovery = false;
    if (restoreJournal.present) {
      const { recoverRestoreJournal } = require('./data-restore-service');
      recoverRestoreJournal({
        repoRoot,
        ownerDataRoot,
        dataFile: config.dataFile,
        agentDataDirectory: config.agentDataDirectory,
        tenantId: config.defaultTenantId,
        storageEngine: 'sqlite',
        databaseFile: config.databaseFile || path.join(config.agentDataDirectory, 'orient.db')
      });
      const remainingRestore = inspectJournalFile(restoreJournalPath);
      if (remainingRestore.present) {
        fail('BACKUP_RESTORE_RECOVERY_REQUIRED',
          'Restore recovery did not remove the active SQLite restore journal; startup remains blocked.\n' + details);
      }
      restoredRecovery = true;
    }
    if (memoryJournal.present) {
      fail('BACKUP_SQLITE_JSON_JOURNAL_UNEXPECTED',
        'A JSON memory transaction journal exists while SQLite is selected. It was preserved and no JSON recovery was attempted.\n' + details);
    }
    rejectOrphanJournalTemps(config.agentDataDirectory);
    return restoredRecovery
      ? { recovered: true, journal: 'restore-journal.json' }
      : { recovered: false, journal: null };
  }

  if (persistenceMode !== 'json') {
    if (restoreJournal.present || memoryJournal.present) {
      fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
        'Recovery journals are not supported by the selected persistence engine. No adapter was created.\n' + details);
    }
    return { recovered: false, journal: null };
  }

  if (restoreJournal.present) {
    const { recoverRestoreJournal } = require('./data-restore-service');
    recoverRestoreJournal({
      repoRoot,
      ownerDataRoot,
      dataFile: config.dataFile,
      agentDataDirectory: config.agentDataDirectory,
      tenantId: config.defaultTenantId
    });
    const remainingRestore = inspectJournalFile(restoreJournalPath);
    if (remainingRestore.present) {
      fail('BACKUP_RESTORE_RECOVERY_REQUIRED',
        'Restore recovery did not remove the active journal; startup remains blocked.\n' + details);
    }
  }

  rejectOrphanJournalTemps(config.agentDataDirectory);

  const remainingMemory = inspectJournalFile(memoryJournalPath);
  if (remainingMemory.present) {
    const coordinator = new MemoryTransactionCoordinator({
      memoryFile: config.dataFile,
      auditFile: path.join(config.agentDataDirectory, 'memory-audit.json'),
      journalFile: memoryJournalPath
    });
    const result = coordinator.recover();
    const remaining = inspectJournalFile(memoryJournalPath);
    if (remaining.present) {
      fail('MEMORY_TRANSACTION_RECOVERY_FAILED',
        'The memory transaction journal remains after recovery; startup is blocked.\n' + details);
    }
    return { recovered: result.recovered, journal: 'memory-transaction-journal.json' };
  }

  return { recovered: false, journal: null };
}

module.exports = { runStartupRecoveryGate, inspectRecoveryJournals, inspectJournalFile, describeJournalPaths, rejectOrphanJournalTemps };
