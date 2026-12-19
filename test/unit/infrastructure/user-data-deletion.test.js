'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, password } = require('../../helpers/user-data-deletion-fixture');

function run(options) {
  return require('../../../src/infrastructure/data-maintenance/user-data-deletion').deleteUserData(options);
}

const tenant = { kind: 'tenant', tenantId: 'tenant-a' };
const authorize = { scope: tenant, password, confirmation: 'DELETE:tenant-a' };

test('tenant deletion proves ownership, revokes owner sessions, and verifies that other data survives', async t => {
  const site = fixture(t);
  const { write, read, repoRoot, ownerDataRoot, agentDataDirectory } = site;
  const account = { id: 'shared-account', username: 'fixture' };
  write(ownerDataRoot, 'users.json', [account]);
  const executions = [
    { executionId: 'a', metadata: { tenantId: 'tenant-a', userId: 'a-user' } },
    { executionId: 'b', metadata: { tenantId: 'tenant-b', userId: 'b-user' } }
  ];
  write(agentDataDirectory, 'executions.json', executions);
  write(agentDataDirectory, 'approvals.json', {
    first: { executionId: 'a' }, second: { executionId: 'b' }
  });
  const result = await run({ ...site, ...authorize });
  assert.equal(result.verified, true);
  assert.deepEqual(read(agentDataDirectory, 'executions.json'), [executions[1]]);
  assert.deepEqual(read(agentDataDirectory, 'approvals.json'), { second: { executionId: 'b' } });
  assert.deepEqual(read(ownerDataRoot, 'owner.json').sessions, []);
  assert.deepEqual(read(ownerDataRoot, 'users.json'), [account]);
  assert.deepEqual(read(repoRoot, 'backup.json'), [{ note: 'retained backup fixture' }]);
});

test('tenant deletion rejects contradictory or unprovable legacy ownership before touching stores', async t => {
  const site = fixture(t);
  const { write, read, agentDataDirectory, ownerDataRoot } = site;
  const execution = { executionId: 'a', metadata: { tenantId: 'tenant-a' } };
  write(agentDataDirectory, 'executions.json', [execution]);
  for (const approval of [{ executionId: 'missing' }, { executionId: 'a', metadata: { tenantId: 'tenant-b' } }]) {
    write(agentDataDirectory, 'approvals.json', { first: approval });
    await assert.rejects(run({ ...site, ...authorize }), { code: 'DATA_DELETE_OWNERSHIP_UNPROVEN' });
    assert.deepEqual(read(agentDataDirectory, 'executions.json'), [execution]);
    assert.equal(read(ownerDataRoot, 'owner.json').sessions.length, 1);
  }
});

test('pending deletion blocks startup and resumes only the approved scope after partial progress', async t => {
  const site = fixture(t);
  const { write, read, repoRoot, agentDataDirectory, ownerDataRoot, config } = site;
  write(agentDataDirectory, 'executions.json', [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }]);
  await assert.rejects(run({ ...site, ...authorize, password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  await assert.rejects(run({ ...site, ...authorize, confirmation: 'DELETE:tenant-b' }), { code: 'DATA_DELETE_CONFIRMATION_REQUIRED' });
  await assert.rejects(run({
    ...site, ...authorize,
    afterWrite() { throw Object.assign(new Error('simulated interruption'), { code: 'TEST_INTERRUPTED' }); }
  }), { code: 'TEST_INTERRUPTED' });
  const { runStartupRecoveryGate } = require('../../../src/infrastructure/backup/startup-recovery-gate');
  assert.throws(() => runStartupRecoveryGate({ repoRoot, config, ownerDataRoot }), { code: 'DATA_DELETE_RESUME_REQUIRED' });
  await assert.rejects(run({ ...site, ...authorize, scope: { kind: 'all' }, confirmation: 'DELETE:ALL', resume: true }), {
    code: 'DATA_DELETE_PLAN_MISMATCH'
  });
  assert.equal((await run({ ...site, ...authorize, resume: true })).verified, true);
  assert.deepEqual(read(agentDataDirectory, 'executions.json'), []);
  assert.deepEqual(read(ownerDataRoot, 'owner.json').sessions, []);
  assert.doesNotThrow(() => runStartupRecoveryGate({ repoRoot, config, ownerDataRoot }));
});

test('installation deletion clears accounts and their activity, preserving the owner verifier, audit ledger and backups', async t => {
  const site = fixture(t);
  const { write, read, repoRoot, ownerDataRoot, agentDataDirectory } = site;
  const passwordHash = read(ownerDataRoot, 'owner.json').passwordHash;
  write(ownerDataRoot, 'users.json', [{ id: 'old-user' }]);
  write(ownerDataRoot, 'owner-chat-conversation.json', { history: ['private fixture'] });
  for (const file of ['access-audit.jsonl', 'access-audit.jsonl.1']) {
    fs.writeFileSync(path.join(agentDataDirectory, file), 'private access metadata\n', { mode: 0o600 });
  }
  for (const file of ['server-activity.jsonl', 'server-activity.jsonl.1']) {
    fs.writeFileSync(path.join(ownerDataRoot, file), 'private activity metadata\n', { mode: 0o600 });
  }
  await run({ ...site, scope: { kind: 'all' }, password, confirmation: 'DELETE:ALL' });
  assert.deepEqual(read(ownerDataRoot, 'users.json'), []);
  assert.equal(fs.existsSync(path.join(ownerDataRoot, 'owner-chat-conversation.json')), false);
  assert.equal(fs.existsSync(path.join(agentDataDirectory, 'access-audit.jsonl')), false);
  assert.equal(fs.existsSync(path.join(agentDataDirectory, 'access-audit.jsonl.1')), false);
  assert.equal(fs.existsSync(path.join(ownerDataRoot, 'server-activity.jsonl')), false);
  assert.equal(fs.existsSync(path.join(ownerDataRoot, 'server-activity.jsonl.1')), false);
  assert.equal(read(ownerDataRoot, 'owner.json').passwordHash, passwordHash);
  assert.deepEqual(read(ownerDataRoot, 'owner.json').sessions, []);
  assert.deepEqual(read(repoRoot, 'backup.json'), [{ note: 'retained backup fixture' }]);
  const history = await site.actionAudit.export();
  assert.match(history, /data\.deletion\.started/);
  assert.match(history, /data\.deletion\.completed/);
  assert.doesNotMatch(history, /maintenanceSkipped|old-user|private|example\.test/);
});

test('an unavailable deletion start audit blocks user-data changes', async t => {
  const site = fixture(t);
  const rows = [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }];
  site.write(site.agentDataDirectory, 'executions.json', rows);
  const actionAudit = { async record() { throw Object.assign(new Error('offline'), { code: 'TEST_AUDIT_OFFLINE' }); } };
  await assert.rejects(run({ ...site, ...authorize, actionAudit }), { code: 'TEST_AUDIT_OFFLINE' });
  assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), rows);
  assert.equal(site.read(site.ownerDataRoot, 'owner.json').sessions.length, 1);
});

test('SQLite tenant deletion derives legacy child ownership and survives interruption after committing', async t => {
  const site = fixture(t, 'sqlite');
  const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
  const filePath = path.join(site.agentDataDirectory, 'orient.db');
  const sql = new SqlitePersistence({ filePath });
  for (const [id, tenantId] of [['a', 'tenant-a'], ['b', 'tenant-b']]) {
    sql.db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)',
      [id, JSON.stringify({ executionId: id, metadata: { tenantId } }), '2026-01-01']);
    sql.db.run('INSERT INTO idempotency(key,payload,status,updated_at) VALUES (?,?,?,?)',
      [id, JSON.stringify({ executionId: id }), 'completed', '2026-01-01']);
  }
  sql.close();
  const actionAudit = {
    async record(event) {
      if (event.type === 'data.deletion.completed') {
        throw Object.assign(new Error('interrupted after commit'), { code: 'TEST_INTERRUPTED' });
      }
      return site.actionAudit.record(event);
    }
  };
  await assert.rejects(run({ ...site, ...authorize, actionAudit }), { code: 'TEST_INTERRUPTED' });
  const result = await run({ ...site, ...authorize, resume: true });
  assert.equal(result.verified, true);
  assert.deepEqual(result.stores.filter(row => row.store === 'idempotency'), [{ store: 'idempotency', removed: 1 }]);
  const reopened = new SqlitePersistence({ filePath });
  try {
    assert.deepEqual(reopened.db.query('SELECT execution_id FROM executions').map(row => row.execution_id), ['b']);
    assert.deepEqual(reopened.db.query('SELECT key FROM idempotency').map(row => row.key), ['b']);
  } finally { reopened.close(); }
});

test('deletion CLI requires explicit scope confirmation and interactive password entry', async () => {
  const { main, parseArgs } = require('../../../bin/orient-data');
  const args = ['delete', 'apply', '--tenant', 'tenant-a', '--confirm', 'DELETE:tenant-a', '--resume'];
  assert.deepEqual(parseArgs(args), { command: 'delete-apply', scope: tenant, confirmation: 'DELETE:tenant-a', resume: true });
  assert.throws(() => main(['delete', 'apply', '--all', '--confirm', 'DELETE:tenant-a']),
    { code: 'DATA_DELETE_CONFIRMATION_REQUIRED' });
  if (!process.stdin.isTTY) {
    assert.throws(() => main(args), { code: 'DATA_DELETE_OWNER_PASSWORD_TTY_REQUIRED' });
  }
});

test('SIGKILL during SQLite deletion resumes, compacts free pages and preserves the other tenant', async t => {
  const { spawnSync } = require('node:child_process');
  const site = fixture(t, 'sqlite');
  const { repoRoot, ownerDataRoot, config, agentDataDirectory } = site;
  const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
  const filePath = path.join(agentDataDirectory, 'orient.db');
  const sql = new SqlitePersistence({ filePath });
  try {
    for (const [id, tenantId, note] of [['a', 'tenant-a', 'x'.repeat(200_000)], ['b', 'tenant-b', 'retained']]) {
      sql.db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)',
        [id, JSON.stringify({ executionId: id, metadata: { tenantId }, note }), '2026-01-01']);
    }
  } finally { sql.close(); }
  site.write(path.dirname(config.dataFile), 'memories.json', [{ tenantId: 'tenant-a', text: 'legacy fixture' }]);
  const deletion = require.resolve('../../../src/infrastructure/data-maintenance/user-data-deletion');
  const ledgerPath = require.resolve('../../../src/infrastructure/security/action-audit-ledger');
  const options = { repoRoot, ownerDataRoot, config, ...authorize };
  const child = spawnSync(process.execPath, ['-e', `
    const options = JSON.parse(process.argv[1]);
    const Ledger = require(process.argv[3]);
    require(process.argv[2]).deleteUserData({
      ...options, actionAudit: new Ledger(process.argv[4]),
      afterWrite(store) {
        if (store === 'database') process.kill(process.pid, 'SIGKILL');
      }
    }).catch(error => { console.error(error.code); process.exitCode = 1; });
  `, JSON.stringify(options), deletion, ledgerPath, site.actionAudit.file], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const { DatabaseSync } = require('node:sqlite');
  const interrupted = new DatabaseSync(filePath, { readOnly: true });
  try {
    assert.deepEqual(interrupted.prepare('SELECT execution_id FROM executions ORDER BY execution_id')
      .all().map(row => row.execution_id), ['a', 'b']);
  } finally { interrupted.close(); }
  await assert.rejects(run({ ...site, ...authorize, resume: true }), { code: 'BACKUP_MAINTENANCE_LOCK_STALE' });
  const { recoverMaintenanceLock } = require('../../../src/infrastructure/backup/maintenance-lock');
  recoverMaintenanceLock({ repoRoot, confirmation: 'RECOVER-ORIENT-MAINTENANCE-LOCK', reason: 'fixture crash' });
  const result = await run({ ...site, ...authorize, resume: true });
  assert.equal(result.verified, true);
  const reopened = new SqlitePersistence({ filePath });
  try {
    assert.deepEqual(reopened.db.query('SELECT execution_id FROM executions').map(row => row.execution_id), ['b']);
    assert.equal(reopened.db.query('PRAGMA freelist_count')[0].freelist_count, 0);
  } finally { reopened.close(); }
  assert.equal(site.read(path.dirname(config.dataFile), 'memories.json')[0].text, 'legacy fixture');
  const report = JSON.stringify(result);
  for (const item of ['memories.json', 'SQLite', 'dead tuples', 'owner email', 'cli-session.json', 'secure erasure']) {
    assert.ok(report.includes(item), item);
  }
});

test('deletion refuses orphaned restore before-images even when the main restore journal is absent', async t => {
  const site = fixture(t);
  const stages = path.join(site.agentDataDirectory, '.orient-restore', 'abandoned');
  fs.mkdirSync(stages, { recursive: true, mode: 0o700 });
  site.write(stages, 'before-image.json', { privateFixture: true });
  const row = { executionId: 'a', tenantId: 'tenant-a' };
  site.write(site.agentDataDirectory, 'executions.json', [row]);
  await assert.rejects(run({ ...site, ...authorize }), { code: 'DATA_DELETE_RECOVERY_REQUIRED' });
  assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), [row]);
  assert.deepEqual(site.read(stages, 'before-image.json'), { privateFixture: true });
});


test('owner can abort a diverged deletion and unblock startup without changing any data files', async t => {
  const site = fixture(t);
  const original = [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }];
  site.write(site.agentDataDirectory, 'executions.json', original);
  await assert.rejects(run({
    ...site, ...authorize,
    afterWrite() { throw Object.assign(new Error('interrupted'), { code: 'TEST_INTERRUPTED' }); }
  }), { code: 'TEST_INTERRUPTED' });
  const intervening = [...original, { executionId: 'later', metadata: { tenantId: 'tenant-b' } }];
  site.write(site.agentDataDirectory, 'executions.json', intervening);
  await assert.rejects(run({ ...site, ...authorize, resume: true }), { code: 'DATA_DELETE_PLAN_DIVERGED' });

  const abort = require('../../../src/infrastructure/data-maintenance/user-data-deletion').abortUserDataDeletion;
  const beforeOwner = fs.readFileSync(path.join(site.ownerDataRoot, 'owner.json'));
  const load = require('../../../src/infrastructure/backup/startup-recovery-gate').runStartupRecoveryGate;
  assert.throws(() => load(site), { code: 'DATA_DELETE_RESUME_REQUIRED' });
  await assert.rejects(abort({ ...site, confirmation: 'ABORT:DELETE', password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  await assert.rejects(abort({ ...site, confirmation: 'wrong', password }), { code: 'DATA_DELETE_ABORT_CONFIRMATION_REQUIRED' });
  const result = await abort({ ...site, confirmation: 'ABORT:DELETE', password });
  assert.equal(result.aborted, true);
  assert.equal(result.auditRecorded, true);
  assert.equal(result.rollbackPerformed, false);
  assert.deepEqual(fs.readFileSync(path.join(site.ownerDataRoot, 'owner.json')), beforeOwner);
  assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), intervening);
  assert.equal(fs.existsSync(path.join(site.agentDataDirectory, 'deletion-journal.json')), false);
  assert.match(await site.actionAudit.export(), /data\.deletion\.aborted/);
  assert.doesNotThrow(() => load(site));
});


test('abort can abandon a plan without deleting data even when the audit ledger is full', async t => {
  const site = fixture(t);
  const row = { executionId: 'a', metadata: { tenantId: 'tenant-a' } };
  site.write(site.agentDataDirectory, 'executions.json', [row]);
  const actionAudit = { async record() { throw Object.assign(new Error('full'), { code: 'ACTION_AUDIT_CAPACITY' }); } };
  await assert.rejects(run({ ...site, ...authorize, actionAudit }), { code: 'ACTION_AUDIT_CAPACITY' });
  const { abortUserDataDeletion } = require('../../../src/infrastructure/data-maintenance/user-data-deletion');
  const result = await abortUserDataDeletion({ ...site, confirmation: 'ABORT:DELETE', password, actionAudit });
  assert.deepEqual([result.aborted, result.auditRecorded, result.rollbackPerformed], [true, false, false]);
  assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), [row]);
});

function sqliteWithFailedVacuum(t, message = 'private vacuum error fixture') {
  const { DatabaseSync } = require('node:sqlite');
  const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
  const site = fixture(t, 'sqlite');
  const file = path.join(site.agentDataDirectory, 'orient.db');
  const initial = new SqlitePersistence({ filePath: file });
  try {
    initial.db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)',
      ['a', JSON.stringify({ executionId: 'a', metadata: { tenantId: 'tenant-a' } }), '2026-01-01']);
  } finally { initial.close(); }
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (statement) {
    if (statement === 'VACUUM') {
      throw Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR' });
    }
    return exec.call(this, statement);
  });

  return { site, file, DatabaseSync };
}

test('SQLite deletion writes the VACUUM error code and message to stderr only', async t => {
  const { site, file, DatabaseSync } = sqliteWithFailedVacuum(t);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const result = await run({ ...site, ...authorize });
  assert.equal(result.verified, true);
  assert.deepEqual(result.maintenance, {
    operation: 'VACUUM', tables: [], skipped: [{ table: 'executions', reason: 'vacuum failed' }]
  });
  assert.equal(fs.existsSync(path.join(site.agentDataDirectory, 'deletion-journal.json')), false);
  assert.doesNotMatch(JSON.stringify(result), /ERR_SQLITE_ERROR|private vacuum error fixture/);
  assert.match(stderr.mock.calls.map(call => call.arguments[0]).join(''), /ERR_SQLITE_ERROR.*private vacuum error fixture/);
  assert.match(await site.actionAudit.export(), /data\.deletion\.completed/);
  const verified = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(verified.prepare('SELECT COUNT(*) AS count FROM executions').get().count, 0); }
  finally { verified.close(); }
});

test('VACUUM diagnostics redact driver secrets before truncation and never include them in the JSON result', async t => {
  const shortUrl = new URL('postgresql://host/db');
  shortUrl.username = 'user';
  shortUrl.password = 'pass';
  const longUrl = new URL(shortUrl);
  const longPassword = 'private-fixture-credential-'.repeat(64);
  longUrl.password = longPassword;
  const password = 'hunter2';
  const keyPath = '/path/key.pem';
  const afterSecrets = 'diagnostic text after credentials';
  const limit = 1024;
  const message = [shortUrl.href, `password=${password}`, `sslkey=${keyPath}`,
    longUrl.href, afterSecrets, '.'.repeat(limit), 'beyond diagnostic limit'].join(' ');
  assert.ok(message.indexOf(afterSecrets) > limit);

  const { site } = sqliteWithFailedVacuum(t, message);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const result = await run({ ...site, ...authorize });
  const output = stderr.mock.calls.map(call => call.arguments[0]).join('');
  const diagnostics = output.split('\n').filter(line => line.startsWith('orient-data: SQLite VACUUM '));
  assert.equal(diagnostics.length, 1, 'expected one SQLite diagnostic on stderr');
  const line = /^orient-data: SQLite VACUUM \[ERR_SQLITE_ERROR\] (.*)$/.exec(diagnostics[0]);
  assert.ok(line, 'expected the SQLite driver error code');
  const diagnostic = JSON.parse(line[1]);
  assert.equal(diagnostic.length, limit);
  assert.ok(diagnostic.includes(afterSecrets));
  assert.ok(!diagnostic.includes('beyond diagnostic limit'));
  assert.equal(result.verified, true);
  for (const secret of [shortUrl.href, 'user:pass', 'host/db', password, keyPath, 'private-fixture-credential-']) {
    assert.equal(output.includes(secret), false, 'stderr must not contain the fixture secret');
    assert.equal(JSON.stringify(result).includes(secret), false, 'the JSON result must not contain the fixture secret');
  }
});

test('deletion completion persists a maintenance-skipped flag without error details', async t => {
  const { site } = sqliteWithFailedVacuum(t);
  const result = await run({ ...site, ...authorize });
  const ActionAuditLedger = require('../../../src/infrastructure/security/action-audit-ledger');
  const reopened = new ActionAuditLedger(site.actionAudit.file);
  const history = await reopened.export();
  const completion = history.trim().split('\n').map(line => JSON.parse(line))
    .find(event => event.type === 'data.deletion.completed');
  assert.equal(completion.actionId, result.operationId);
  assert.equal(completion.maintenanceSkipped, true);
  assert.doesNotMatch(history, /ERR_SQLITE_ERROR|private vacuum error fixture/);
});

test('owner-authenticated abort abandons malformed and oversized journals without touching user data', async t => {
  const { abortUserDataDeletion } = require('../../../src/infrastructure/data-maintenance/user-data-deletion');
  const { MAX_RAW_BYTES } = require('../../../src/infrastructure/backup/data-export-service');
  const { runStartupRecoveryGate } = require('../../../src/infrastructure/backup/startup-recovery-gate');
  for (const corrupt of ['{broken', '{"version":1}', 'oversized']) {
    const site = fixture(t);
    const userData = [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }];
    site.write(site.agentDataDirectory, 'executions.json', userData);
    const journal = path.join(site.agentDataDirectory, 'deletion-journal.json');
    fs.writeFileSync(journal, corrupt, { mode: 0o600 });
    if (corrupt === 'oversized') fs.truncateSync(journal, MAX_RAW_BYTES + 1);
    const options = { ...site, confirmation: 'ABORT:DELETE', password };
    await assert.rejects(abortUserDataDeletion({ ...options, password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
    assert.ok(fs.existsSync(journal));
    const result = await abortUserDataDeletion(options);
    assert.equal(result.aborted, true);
    assert.equal(result.journalCorrupt, true);
    assert.equal(result.operationId, null);
    assert.equal(fs.existsSync(journal), false);
    assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), userData);
    assert.equal(site.read(site.ownerDataRoot, 'owner.json').sessions.length, 1);
    assert.match(await site.actionAudit.export(), /data\.deletion\.aborted/);
    assert.doesNotThrow(() => runStartupRecoveryGate(site));
  }
});

async function preparedJournal(site) {
  const actionAudit = { async record() { throw Object.assign(new Error('fixture interruption'), { code: 'TEST_PAUSED' }); } };
  await assert.rejects(run({ ...site, ...authorize, actionAudit }), { code: 'TEST_PAUSED' });
  return path.join(site.agentDataDirectory, 'deletion-journal.json');
}

test('abort under a different owner data root rejects a valid journal without changing any files', async t => {
  const site = fixture(t);
  const other = fixture(t);
  const { abortUserDataDeletion } = require('../../../src/infrastructure/data-maintenance/user-data-deletion');
  site.write(site.agentDataDirectory, 'executions.json', [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }]);
  other.write(other.ownerDataRoot, 'users.json', [{ id: 'other-account' }]);
  const journal = await preparedJournal(site);
  const files = [
    journal, path.join(site.agentDataDirectory, 'executions.json'), path.join(site.ownerDataRoot, 'owner.json'),
    path.join(other.ownerDataRoot, 'owner.json'), path.join(other.ownerDataRoot, 'users.json')
  ];
  const before = files.map(file => fs.readFileSync(file));
  await assert.rejects(abortUserDataDeletion({
    ...site, ownerDataRoot: other.ownerDataRoot, confirmation: 'ABORT:DELETE', password
  }), { code: 'DATA_DELETE_PLAN_MISMATCH' });
  assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
});

test('the runbook covers authenticated abort of a future-version journal with data retained', async t => {
  const site = fixture(t);
  const { abortUserDataDeletion } = require('../../../src/infrastructure/data-maintenance/user-data-deletion');
  const executions = [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }];
  site.write(site.agentDataDirectory, 'executions.json', executions);
  const journal = await preparedJournal(site);
  site.write(site.agentDataDirectory, path.basename(journal), {
    ...site.read(site.agentDataDirectory, path.basename(journal)), version: 2
  });
  const options = { ...site, confirmation: 'ABORT:DELETE', password };
  await assert.rejects(abortUserDataDeletion({ ...options, password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  assert.ok(fs.existsSync(journal));
  const outcome = await abortUserDataDeletion(options);
  assert.equal(outcome.journalCorrupt, true);
  assert.equal(outcome.operationId, null);
  assert.equal(fs.existsSync(journal), false);
  assert.deepEqual(site.read(site.agentDataDirectory, 'executions.json'), executions);
  assert.match(fs.readFileSync(path.join(__dirname, '../../../docs/security/USER-DATA-DELETION.md'), 'utf8'),
    /future journal version is treated as corrupt.*authenticated .*owner.*abort/i);
});
