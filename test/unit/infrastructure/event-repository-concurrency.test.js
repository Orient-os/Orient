const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { principalizedRepository } = require('../../helpers/json-persistence-principal');
const EventRepository = principalizedRepository(
  require('../../../src/infrastructure/persistence/json/event.repository')
);

test('serializes concurrent appendMany mutations without losing events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-events-'));
  const file = path.join(dir, 'events.json');
  const worker = path.join(dir, 'worker.js');
  fs.writeFileSync(worker, `
    const { principalizedRepository } = require(${JSON.stringify(path.resolve(__dirname, '../../helpers/json-persistence-principal'))});
    const EventRepository = principalizedRepository(require(${JSON.stringify(path.resolve(__dirname, '../../../src/infrastructure/persistence/json/event.repository'))}));
    const repo = new EventRepository(process.argv[2]);
    const id = process.argv[3];
    repo.appendMany([{ id, type: 'concurrent.test', executionId: 'exec-1', data: { tenantId: 'tenant-a' } }], { tenantId: 'tenant-a' });
  `);

  await Promise.all(Array.from({ length: 6 }, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, file, `event-${index}`], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`)));
  })));

  const repo = new EventRepository(file);
  const events = repo.findByExecutionId('exec-1', { tenantId: 'tenant-a' });
  assert.equal(events.length, 6);
  assert.deepEqual(new Set(events.map(event => event.id)), new Set(Array.from({ length: 6 }, (_, index) => `event-${index}`)));
});


test('event repository does not reclaim an old lock owned by a live process', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-event-live-lock-'));
  const file = path.join(dir, 'events.json');
  const repo = new EventRepository(file, { lockTimeoutMs: 20 });
  try {
    fs.mkdirSync(repo.lockPath);
    fs.writeFileSync(path.join(repo.lockPath, 'owner.json'), JSON.stringify({
      token: 'live-owner', pid: process.pid, hostname: os.hostname(), acquiredAt: new Date(0).toISOString()
    }));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(repo.lockPath, old, old);
    assert.throws(() => repo.withLock(() => 'must not run'),
      error => error.code === 'EVENT_STORAGE_LOCK_TIMEOUT');
    assert.equal(fs.existsSync(repo.lockPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('event repository never reclaims a lock whose owner process appears dead', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-event-dead-lock-'));
  const file = path.join(dir, 'events.json');
  const repo = new EventRepository(file, { lockTimeoutMs: 20 });
  try {
    fs.mkdirSync(repo.lockPath);
    const ownerPath = path.join(repo.lockPath, 'owner.json');
    const marker = JSON.stringify({
      token: 'dead-owner', pid: 2147483647, hostname: os.hostname(), acquiredAt: new Date(0).toISOString()
    });
    fs.writeFileSync(ownerPath, marker);
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(repo.lockPath, old, old);
    assert.throws(
      () => repo.withLock(() => 'must not run'),
      error => error.code === 'EVENT_STORAGE_LOCK_TIMEOUT'
    );
    assert.equal(fs.readFileSync(ownerPath, 'utf8'), marker);
    assert.equal(fs.existsSync(repo.lockPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
