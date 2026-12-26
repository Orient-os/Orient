'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const ActionAuditLedger = require('../security/action-audit-ledger');
const { assertDataRootLayout } = require('../backup/data-export-service');
const { verifyOwnerPasswordReadOnly } = require('../backup/data-restore-service');
const { acquireMaintenanceLock } = require('../backup/maintenance-lock');
const { fail, read, readJson, bytes, digest, writeDurably, fileTargets, references } = require('./deletion-files');
const openDeletionDatabase = require('./deletion-database');

const JOURNAL_NAME = 'deletion-journal.json';
const SHA256 = /^[a-f0-9]{64}$/;
const ABORT_CONFIRMATION = 'ABORT:DELETE';
const OPERATION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const OUTSIDE_SCOPE = [
  'Files from an earlier persistence mode, such as memories.json after switching to SQLite',
  'Physical SQLite free pages and PostgreSQL dead tuples, including storage snapshots',
  'Installation owner email and password verifier',
  'CLI session file (~/.orient/cli-session.json or ORIENT_CLI_SESSION_FILE); its server session is revoked',
  'Existing backups, replication archives, external systems and user-created workspace files'
];

function assertDeletionPlatform() {
  if (process.platform !== 'linux') {
    fail('DATA_DELETE_PLATFORM_UNSUPPORTED', 'User-data deletion is Linux-only. No deletion or recovery command is available on Windows or macOS.');
  }
}

function pendingDeletion(config) {
  const file = path.join(config.agentDataDirectory, JOURNAL_NAME);
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function assertRecoveryClean(config, ownerDataRoot) {
  const restoreStages = path.join(config.agentDataDirectory, '.orient-restore');
  try {
    if (!fs.lstatSync(restoreStages).isDirectory() || fs.readdirSync(restoreStages).length) {
      fail('DATA_DELETE_RECOVERY_REQUIRED', 'Resolve restore staging artifacts before deleting user data');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const directory of [config.agentDataDirectory, path.dirname(config.dataFile), ownerDataRoot]) {
    const names = fs.readdirSync(directory);
    if (names.some(name => name.startsWith('.orient-restore.') || /^(?:restore-journal\.json|memory-transaction-journal\.json|execution-aggregate(?:-journal\.json|\.lock))/.test(name) ||
        /^(?:memories|memory-audit|owner|users|owner-chat-conversation|owner-work-profile|executions|events|approvals|checkpoints|idempotency|provider-consent|provider-models)\.json\.(?:tmp\.|txn\.|init\.|restore\.|lock(?:$|\.))/.test(name) ||
        /^(?:owner|owner-chat-conversation|owner-work-profile)\.json\..*\.tmp$/.test(name) ||
        (name.endsWith('.orient-delete-stage') && name !== JOURNAL_NAME + '.orient-delete-stage' && !pendingDeletion(config)))) {
      fail('DATA_DELETE_RECOVERY_REQUIRED', 'Resolve repository recovery artifacts before deleting user data');
    }
  }
}

function planFile(target, current, scope, owners) {
  return current === null ? { removed: 0, contents: null } : target.transform(current, scope, owners);
}

function assertJournalShape(journal) {
  if (journal?.version !== 1 || typeof journal.id !== 'string' ||
      !OPERATION_ID.test(journal.id) ||
      !Array.isArray(journal.files) || !Array.isArray(journal.tables) ||
      !['prepared', 'started'].includes(journal.phase)) {
    fail('DATA_DELETE_PLAN_INVALID', 'Deletion journal is invalid');
  }
  if ((journal.scope?.kind !== 'all' && journal.scope?.kind !== 'tenant') ||
      (journal.scope.kind === 'tenant' && typeof journal.scope.tenantId !== 'string') ||
      typeof journal.ownerDataRoot !== 'string' || !path.isAbsolute(journal.ownerDataRoot) ||
      !['json', 'sqlite', 'postgres'].includes(journal.mode) ||
      (journal.database !== null && typeof journal.database !== 'string')) {
    fail('DATA_DELETE_PLAN_INVALID', 'Deletion journal has invalid scope or storage metadata');
  }
  const validDigest = value => value === null || (typeof value === 'string' && SHA256.test(value));
  if (journal.files.some(entry => !entry || typeof entry.id !== 'string' ||
      !validDigest(entry.before) || !validDigest(entry.after) ||
      !Number.isSafeInteger(entry.removed) || entry.removed < 0) ||
      new Set(journal.files.map(entry => entry.id)).size !== journal.files.length ||
      journal.tables.some(row => !row || typeof row.name !== 'string' || !Number.isSafeInteger(row.count) ||
        row.count < 0 || typeof row.fingerprint !== 'string' || !SHA256.test(row.fingerprint)) ||
      new Set(journal.tables.map(row => row.name)).size !== journal.tables.length) {
    fail('DATA_DELETE_PLAN_INVALID', 'Deletion plan contains invalid store metadata');
  }
}

function verifyPlan(journal, scope, config, ownerDataRoot, database) {
  assertJournalShape(journal);
  if (journal.scope?.kind !== scope.kind || journal.scope?.tenantId !== scope.tenantId ||
      journal.mode !== config.persistenceMode || journal.ownerDataRoot !== ownerDataRoot ||
      journal.database !== (database?.identity || null)) {
    fail('DATA_DELETE_PLAN_MISMATCH', 'The requested scope or storage does not match the pending deletion');
  }
}

function abortSnapshot(file) {
  let info;
  try { info = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let contents;
  try { contents = read(file); } catch (error) {
    // The bounded reader checks file type, ownership, and link count before size.
    if (error.code !== 'BACKUP_SOURCE_TOO_LARGE') throw error;
    const fingerprint = [info.dev, info.ino, info.mode, info.nlink, info.uid, info.size, info.mtimeNs, info.ctimeNs].join(':');
    return { journal: null, fingerprint };
  }
  if (contents === null) return null;
  let journal;
  try {
    journal = readJson(contents);
    assertJournalShape(journal);
  } catch (error) {
    if (!['DATA_DELETE_PLAN_INVALID', 'DATA_DELETE_RECORD_INVALID'].includes(error.code)) throw error;
    journal = null;
  }
  return { journal, fingerprint: digest(contents) };
}

async function deleteUserData({
  repoRoot, config, ownerDataRoot, scope, confirmation, password, resume = false,
  actionAudit = null, afterWrite = null
}) {
  assertDeletionPlatform();
  if (!['json', 'sqlite', 'postgres'].includes(config?.persistenceMode) ||
      config.agentDataDirectory !== path.join(repoRoot, 'data', 'agent') ||
      config.dataFile !== path.join(repoRoot, 'data', 'memories.json')) {
    fail('DATA_DELETE_MODE_UNSUPPORTED', 'Data deletion requires a supported engine and the installation data layout');
  }
  const selective = scope?.kind === 'tenant' && typeof scope.tenantId === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(scope.tenantId);
  if (!selective && (scope?.kind !== 'all' || scope.tenantId !== undefined)) {
    fail('DATA_DELETE_SCOPE_INVALID', 'Select exactly one tenant or all installation user data');
  }
  if (confirmation !== (selective ? 'DELETE:' + scope.tenantId : 'DELETE:ALL')) {
    fail('DATA_DELETE_CONFIRMATION_REQUIRED', 'The confirmation must match the requested deletion scope');
  }

  assertDataRootLayout(repoRoot, ownerDataRoot);
  const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
  const journalFile = path.join(config.agentDataDirectory, JOURNAL_NAME);
  let database;
  try {
    const owner = verifyOwnerPasswordReadOnly({ ownerDataRoot, password });
    const pending = read(journalFile);
    if (Boolean(pending) !== resume) {
      fail(pending ? 'DATA_DELETE_RESUME_REQUIRED' : 'DATA_DELETE_PLAN_MISSING',
        pending ? 'A deletion is pending; resume the confirmed scope' : 'There is no pending deletion to resume');
    }
    assertRecoveryClean(config, ownerDataRoot);
    const targets = fileTargets({ config, ownerDataRoot, scope });
    if (digest(read(owner.stateFile)) !== owner.identitySha256) {
      fail('DATA_DELETE_OWNER_CHANGED', 'Owner authentication changed during deletion preflight');
    }
    const owners = references(targets, scope);
    database = await openDeletionDatabase(config, scope);
    const databaseRows = database ? await database.collect() : [];
    const tablePlan = databaseRows.map(({ name, count, fingerprint }) => ({ name, count, fingerprint }));

    let journal;
    if (pending) {
      journal = readJson(pending);
      verifyPlan(journal, scope, config, ownerDataRoot, database);
      if (journal.tables.length !== tablePlan.length || tablePlan.some((row, index) =>
        row.name !== journal.tables[index].name || (row.count !== 0 &&
          (row.count !== journal.tables[index].count || row.fingerprint !== journal.tables[index].fingerprint)))) {
        fail('DATA_DELETE_PLAN_DIVERGED', 'Database contents changed after deletion was approved');
      }
    } else {
      const files = [...targets.entries].map(([id, target]) => {
        const current = read(target.file);
        const result = planFile(target, current, scope, owners);
        return { id, before: digest(current), after: digest(result.contents), removed: result.removed };
      });
      journal = {
        version: 1, id: randomUUID(), scope, mode: config.persistenceMode, ownerDataRoot,
        database: database?.identity || null, phase: 'prepared', files, tables: tablePlan
      };
      writeDurably(journalFile, bytes(journal));
    }

    // Verify every still-present source against the approved plan before the next write.
    const plannedIds = new Set(journal.files.map(entry => entry.id));
    if ([...targets.entries.keys()].some(id => !plannedIds.has(id))) {
      fail('DATA_DELETE_PLAN_DIVERGED', 'A new source appeared after deletion was approved');
    }
    const changes = journal.files.map(entry => {
      const target = targets.resolve(entry.id);
      const current = read(target.file);
      const actual = digest(current);
      if (actual === entry.after) return null;
      if (actual !== entry.before) fail('DATA_DELETE_PLAN_DIVERGED', 'A file changed after deletion was approved');
      const result = planFile(target, current, scope, owners);
      if (digest(result.contents) !== entry.after || result.removed !== entry.removed) {
        fail('DATA_DELETE_PLAN_DIVERGED', 'File ownership no longer matches the deletion plan');
      }
      return { target, entry, result };
    }).filter(Boolean);

    const ledger = actionAudit || new ActionAuditLedger(ActionAuditLedger.runtimeFile({ projectRoot: repoRoot, ownerDataRoot }));
    if (journal.phase === 'prepared') {
      await ledger.record({ type: 'data.deletion.started', actionId: journal.id });
      journal.phase = 'started';
      writeDurably(journalFile, bytes(journal));
    }
    for (const { target, entry, result } of changes) {
      if (digest(read(target.file)) !== entry.before) fail('DATA_DELETE_PLAN_DIVERGED', 'A file changed before its scheduled deletion');
      target.beforeWrite?.();
      writeDurably(target.file, result.contents);
      await afterWrite?.(entry.id);
    }

    if (journal.files.some(entry => digest(read(targets.resolve(entry.id).file)) !== entry.after)) {
      fail('DATA_DELETE_VERIFICATION_FAILED', 'A file failed the deletion verification pass');
    }
    let maintenance = null;
    if (database) {
      await database.remove(databaseRows);
      await afterWrite?.('database');
      if ((await database.collect()).some(row => row.count !== 0)) {
        fail('DATA_DELETE_VERIFICATION_FAILED', 'Database rows remained in the selected scope');
      }
      maintenance = await database.commit(journal.tables.filter(table => table.count > 0).map(table => table.name));
    }
    await ledger.record({
      type: 'data.deletion.completed',
      actionId: journal.id,
      ...(maintenance?.skipped.length ? { maintenanceSkipped: true } : {})
    });
    writeDurably(journalFile, null);
    return {
      ok: true, operationId: journal.id, scope, verified: true,
      stores: [
        ...journal.files.filter(entry => entry.removed).map(({ id, removed }) => ({ store: id, removed })),
        ...journal.tables.filter(entry => entry.count).map(({ name, count }) => ({ store: name, removed: count }))
      ],
      installationOwnerRetained: true,
      maintenance,
      outsideScope: [...OUTSIDE_SCOPE],
      erasure: 'Logical deletion; this is not secure erasure'
    };
  } finally {
    try { await database?.close(); } finally { lock.release(); }
  }
}

async function abortUserDataDeletion({ repoRoot, config, ownerDataRoot, confirmation, password, actionAudit = null }) {
  assertDeletionPlatform();
  if (confirmation !== ABORT_CONFIRMATION) {
    fail('DATA_DELETE_ABORT_CONFIRMATION_REQUIRED', 'Use --confirm ' + ABORT_CONFIRMATION + ' to abandon the pending deletion');
  }
  if (config?.agentDataDirectory !== path.join(repoRoot, 'data', 'agent')) {
    fail('DATA_DELETE_MODE_UNSUPPORTED', 'Deletion abort requires the installation data layout');
  }
  assertDataRootLayout(repoRoot, ownerDataRoot);
  const lock = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
  try {
    const owner = verifyOwnerPasswordReadOnly({ ownerDataRoot, password });
    const file = path.join(config.agentDataDirectory, JOURNAL_NAME);
    const snapshot = abortSnapshot(file);
    if (!snapshot) fail('DATA_DELETE_PLAN_MISSING', 'There is no pending deletion to abort');
    const { journal } = snapshot;
    if (journal && journal.ownerDataRoot !== ownerDataRoot) {
      fail('DATA_DELETE_PLAN_MISMATCH', 'Authenticate using the owner data directory that approved the deletion');
    }
    if (digest(read(owner.stateFile)) !== owner.identitySha256 || abortSnapshot(file)?.fingerprint !== snapshot.fingerprint) {
      fail('DATA_DELETE_PLAN_DIVERGED', 'The owner record or deletion journal changed during abort');
    }
    writeDurably(file, null);

    let auditRecorded = false;
    try {
      const ledger = actionAudit || new ActionAuditLedger(ActionAuditLedger.runtimeFile({ projectRoot: repoRoot, ownerDataRoot }));
      await ledger.record({ type: 'data.deletion.aborted', actionId: journal?.id || null });
      auditRecorded = true;
    } catch {
      // Abort only drops the pending plan. It must still be possible when the ledger is full.
    }
    return {
      ok: true, aborted: true, operationId: journal?.id || null,
      journalCorrupt: journal === null, auditRecorded, rollbackPerformed: false
    };
  } finally {
    lock.release();
  }
}

module.exports = { abortUserDataDeletion, deleteUserData, pendingDeletion };
