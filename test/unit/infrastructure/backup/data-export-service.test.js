'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { makeArchive, MAGIC } = require('../../../../src/infrastructure/backup/data-export-service');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-export-'));
  const repoRoot = path.join(root, 'repo');
  const data = path.join(repoRoot, 'data');
  const agent = path.join(data, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  const memories = [{ id: 'm1', tenantId: 'local', scope: 'personal', text: 'private memory' }];
  const audit = [{ tenantId: 'local', scope: 'personal', action: 'memory.created', memoryId: 'm1' }];
  fs.writeFileSync(path.join(data, 'memories.json'), JSON.stringify(memories) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(agent, 'memory-audit.json'), JSON.stringify(audit) + '\n', { mode: 0o600 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, repoRoot, data, agent, ownerDataRoot, memories, audit };
}

function exportArchive(f, destination) {
  return makeArchive({
    repoRoot: f.repoRoot,
    ownerDataRoot: f.ownerDataRoot,
    tenantId: 'local',
    appVersion: '0.12.0',
    destination
  });
}

test('exports four allowlisted JSON sources with manifest and terminal digest', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const destination = path.join(f.root, 'owner-export.orient');
  const result = exportArchive(f, destination);
  const bytes = fs.readFileSync(destination);
  assert.equal(bytes.subarray(0, MAGIC.length).toString('ascii'), 'ORIENTUE1');
  const manifestLength = bytes.readUInt32BE(MAGIC.length);
  const manifestStart = MAGIC.length + 4;
  const manifest = JSON.parse(bytes.subarray(manifestStart, manifestStart + manifestLength).toString('utf8'));
  assert.equal(manifest.format, 'ORIENT-USER-EXPORT');
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.scopeId, 'local');
  assert.equal(manifest.scope, 'personal');
  assert.deepEqual(manifest.entries.map(entry => entry.name), [
    'memories.json', 'memory-audit.json', 'owner-work-profile.json', 'owner-chat-conversation.json'
  ]);
  const digest = crypto.createHash('sha256').update(bytes.subarray(0, -32)).digest();
  assert.deepEqual(bytes.subarray(-32), digest);
  assert.equal(result.entries, 4);
  assert.equal(result.bytes, bytes.length);
});

test('rejects any raw memory or audit record without explicit owner scope', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const destination = path.join(f.root, 'must-not-exist.orient');
  fs.writeFileSync(path.join(f.data, 'memories.json'), JSON.stringify([
    ...f.memories, { id: 'legacy', text: 'unknown owner' }
  ]));
  assert.throws(() => exportArchive(f, destination), { code: 'BACKUP_SCOPE_MISMATCH' });
  assert.equal(fs.existsSync(destination), false);
});

test('rejects an existing destination without modifying it', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const destination = path.join(f.root, 'existing.orient');
  fs.writeFileSync(destination, 'user-owned-content');
  assert.throws(() => exportArchive(f, destination), { code: 'BACKUP_DESTINATION_EXISTS' });
  assert.equal(fs.readFileSync(destination, 'utf8'), 'user-owned-content');
});

test('rejects symlinked source files and missing audit source', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const memoryPath = path.join(f.data, 'memories.json');
  const real = memoryPath + '.real';
  fs.renameSync(memoryPath, real);
  fs.symlinkSync(real, memoryPath);
  assert.throws(() => exportArchive(f, path.join(f.root, 'symlink.orient')), { code: 'BACKUP_SOURCE_UNSAFE' });
  fs.unlinkSync(memoryPath);
  fs.renameSync(real, memoryPath);
  fs.unlinkSync(path.join(f.agent, 'memory-audit.json'));
  assert.throws(() => exportArchive(f, path.join(f.root, 'missing-audit.orient')), { code: 'BACKUP_SOURCE_MISSING' });
});

test('rejects an unresolved memory transaction journal before creating an archive', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  fs.writeFileSync(path.join(f.agent, 'memory-transaction-journal.json'), '{"version":1}');
  const destination = path.join(f.root, 'journal.orient');
  assert.throws(() => exportArchive(f, destination), { code: 'MEMORY_RECOVERY_REQUIRED' });
  assert.equal(fs.existsSync(destination), false);
});

test('rejects audit records whose persisted owner scope is missing or mismatched', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  fs.writeFileSync(path.join(f.agent, 'memory-audit.json'), JSON.stringify([
    { tenantId: 'another-tenant', scope: 'personal', action: 'memory.created' }
  ]));
  assert.throws(() => exportArchive(f, path.join(f.root, 'audit-scope.orient')), {
    code: 'BACKUP_SCOPE_MISMATCH'
  });
});

test('enforces the 32 MiB raw-source limit before parsing or writing', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const memoryPath = path.join(f.data, 'memories.json');
  const descriptor = fs.openSync(memoryPath, 'w');
  try { fs.ftruncateSync(descriptor, 32 * 1024 * 1024 + 1); } finally { fs.closeSync(descriptor); }
  const destination = path.join(f.root, 'oversized.orient');
  assert.throws(() => exportArchive(f, destination), error =>
    error.code === 'BACKUP_SOURCE_TOO_LARGE' && /32\.00 MiB/.test(error.message)
  );
  assert.equal(fs.existsSync(destination), false);
});

test('records and hashes owner chat/profile payloads without resolving historical task ids', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const profile = { version: 1, mode: 'plan-only', workingPreferences: 'Prefer concise plans', updatedAt: null };
  const chat = {
    version: 1,
    messages: [{
      id: 'message-1', role: 'user', content: 'What happened to my task?',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: 'historical-task-123'
    }]
  };
  fs.writeFileSync(path.join(f.ownerDataRoot, 'owner-work-profile.json'), JSON.stringify(profile));
  fs.writeFileSync(path.join(f.ownerDataRoot, 'owner-chat-conversation.json'), JSON.stringify(chat));
  fs.writeFileSync(path.join(f.ownerDataRoot, 'owner-auth-service-state.json'), JSON.stringify({
    sessions: [{ tokenHash: 'not-for-export' }], failures: [{ ip: '127.0.0.1' }]
  }));
  const destination = path.join(f.root, 'with-owner-data.orient');
  exportArchive(f, destination);
  const bytes = fs.readFileSync(destination);
  const manifestLength = bytes.readUInt32BE(MAGIC.length);
  const manifestStart = MAGIC.length + 4;
  const manifest = JSON.parse(bytes.subarray(manifestStart, manifestStart + manifestLength).toString('utf8'));
  let cursor = manifestStart + manifestLength;
  const payloads = new Map();
  for (const entry of manifest.entries) {
    const payload = bytes.subarray(cursor, cursor + entry.size);
    assert.equal(crypto.createHash('sha256').update(payload).digest('hex'), entry.sha256);
    payloads.set(entry.name, JSON.parse(payload.toString('utf8')));
    cursor += entry.size;
  }
  assert.equal(payloads.get('owner-work-profile.json').mode, 'plan-only');
  assert.equal(payloads.get('owner-chat-conversation.json').messages[0].taskId, 'historical-task-123');
  assert.equal(manifest.entries.some(entry => entry.name.includes('auth-service')), false);
});

test('rejects a broken memory transaction journal symlink', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  fs.symlinkSync(path.join(f.root, 'missing-journal-target'),
    path.join(f.agent, 'memory-transaction-journal.json'));
  assert.throws(() => exportArchive(f, path.join(f.root, 'broken-journal.orient')), {
    code: 'MEMORY_RECOVERY_REQUIRED'
  });
});

test('rejects transaction recovery gate and memory/audit atomic-write artifacts', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  fs.mkdirSync(path.join(f.agent, 'memory-transaction-journal.json.lock.recovery'));
  assert.throws(() => exportArchive(f, path.join(f.root, 'recovery-gate.orient')), {
    code: 'MEMORY_RECOVERY_REQUIRED'
  });
  fs.rmdirSync(path.join(f.agent, 'memory-transaction-journal.json.lock.recovery'));
  fs.writeFileSync(path.join(f.data, 'memories.json.txn.123.uuid'), 'partial');
  assert.throws(() => exportArchive(f, path.join(f.root, 'memory-txn.orient')), {
    code: 'BACKUP_SOURCE_BUSY'
  });
});

test('rejects hard-linked and non-regular memory sources before opening them', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const f = fixture(t);
  const memoryPath = path.join(f.data, 'memories.json');
  const hardlink = path.join(f.data, 'memories-hardlink.json');
  fs.linkSync(memoryPath, hardlink);
  assert.throws(() => exportArchive(f, path.join(f.root, 'hardlink.orient')), {
    code: 'BACKUP_SOURCE_UNSAFE'
  });
  fs.unlinkSync(hardlink);
  fs.unlinkSync(memoryPath);
  fs.mkdirSync(memoryPath);
  assert.throws(() => exportArchive(f, path.join(f.root, 'special-file.orient')), {
    code: 'BACKUP_SOURCE_UNSAFE'
  });
});
