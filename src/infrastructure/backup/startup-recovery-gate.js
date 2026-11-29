'use strict';

const fs = require('node:fs');
const path = require('node:path');
const MemoryTransactionCoordinator = require('../memory/memory-transaction-coordinator');

const MAX_JOURNAL_BYTES = 1024 * 1024;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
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
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        stat.size > MAX_JOURNAL_BYTES ||
        (expectedStat && (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino ||
          stat.size !== expectedStat.size || stat.mtimeMs !== expectedStat.mtimeMs ||
          stat.ctimeMs !== expectedStat.ctimeMs))) {
      fail('BACKUP_RECOVERY_JOURNAL_UNSAFE', 'A recovery journal failed ownership, identity, type, or size verification: ' + filePath);
    }
    const pathStat = fs.lstatSync(filePath);
    if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino ||
        pathStat.size !== stat.size || pathStat.mtimeMs !== stat.mtimeMs ||
        pathStat.ctimeMs !== stat.ctimeMs) {
      fail('BACKUP_RECOVERY_JOURNAL_CHANGED', 'A recovery journal changed while it was being inspected: ' + filePath);
    }
    return { present: true, path: filePath, stat };
  } finally {
    fs.closeSync(descriptor);
  }
}

function cleanupOrphanJournalTemps(agentDataDirectory, { allowCleanup = true } = {}) {
  const prefix = '.restore-journal.';
  const names = fs.readdirSync(agentDataDirectory);
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    if (!allowCleanup) {
      fail('BACKUP_RESTORE_JOURNAL_TEMP_UNEXPECTED', 'A restore-journal temporary for an unrelated restore id blocks startup: ' + path.join(agentDataDirectory, name));
    }
    const match = /^\.restore-journal\.([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(\d+)\.tmp$/i.exec(name);
    if (!match) {
      fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'An unrecognized restore-journal temporary file blocks startup: ' + path.join(agentDataDirectory, name));
    }
    const filePath = path.join(agentDataDirectory, name);
    let descriptor;
    try {
      descriptor = fs.openSync(filePath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
          stat.size > MAX_JOURNAL_BYTES ||
          (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600)) {
        fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'A restore-journal temporary file failed ownership, type, or permission checks');
      }
      const current = fs.lstatSync(filePath);
      if (current.dev !== stat.dev || current.ino !== stat.ino) {
        fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'A restore-journal temporary file changed while being inspected');
      }
    } catch (error) {
      if (error.code === 'ELOOP' || error.code === 'EMLINK' || error.code === 'ENOENT') {
        fail('BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE', 'A restore-journal temporary file is unsafe or changed while being inspected');
      }
      throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    fs.unlinkSync(filePath);
    removed += 1;
  }
  if (removed) {
    const directoryFd = fs.openSync(agentDataDirectory, 'r');
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  }
  return removed;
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
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
          stat.dev !== snapshot.dev || stat.ino !== snapshot.ino ||
          stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs ||
          stat.ctimeMs !== snapshot.ctimeMs || stat.size > MAX_JOURNAL_BYTES) {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
          'The memory transaction journal changed during read-only inspection: ' + filePath);
      }
      const bytes = fs.readFileSync(descriptor);
      const after = fs.fstatSync(descriptor);
      if (after.dev !== stat.dev || after.ino !== stat.ino ||
          after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs || bytes.length !== stat.size) {
        fail('BACKUP_RECOVERY_JOURNAL_CHANGED',
          'The memory transaction journal changed during read-only inspection: ' + filePath);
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
      diagnostics: details
    };
  }
  return {
    status: restore.present ? 'restore-recovery-required' :
      memory.present ? 'memory-recovery-required' : 'clear',
    conflict: false,
    paths,
    journals: {
      restore: restore.present ? { present: true, size: restore.stat.size, mode: restore.stat.mode & 0o7777 } : { present: false },
      memory
    },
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
    if (restoreJournal.present) {
      fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
        'A JSON restore journal cannot be recovered by the SQLite storage engine. No adapter was created.\n' + details);
    }
    if (memoryJournal.present) {
      fail('BACKUP_SQLITE_JSON_JOURNAL_UNEXPECTED',
        'A JSON memory transaction journal exists while SQLite is selected. It was preserved and no JSON recovery was attempted.\n' + details);
    }
    return { recovered: false, journal: null };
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

  cleanupOrphanJournalTemps(config.agentDataDirectory, { allowCleanup: !restorePresent });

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

module.exports = { runStartupRecoveryGate, inspectRecoveryJournals, inspectJournalFile, describeJournalPaths, cleanupOrphanJournalTemps };
