const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { principalizedRepository, jsonPrincipal } = require('../../helpers/json-persistence-principal');
const ExecutionRepository = require('../../../src/infrastructure/persistence/json/execution.repository');
function seedExecution(directory) {
  const executions = new ExecutionRepository(path.join(directory, 'executions.json'));
  executions.insert({ executionId: 'exec-1', userId: 'user-a', metadata: { tenantId: 'tenant-a' }, status: 'completed' },
    { tenantId: 'tenant-a', persistencePrincipal: jsonPrincipal('user-a', 'tenant-a') });
  return executions;
}
const EventRepository = principalizedRepository(
  require('../../../src/infrastructure/persistence/json/event.repository')
);

test('serializes concurrent appendMany mutations without losing events', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.json');
  const worker = path.join(dir, 'worker.js');
  fs.writeFileSync(worker, `
    const { principalizedRepository } = require(${JSON.stringify(path.resolve(__dirname, '../../helpers/json-persistence-principal'))});
    const EventRepository = principalizedRepository(require(${JSON.stringify(path.resolve(__dirname, '../../../src/infrastructure/persistence/json/event.repository'))}));
    const repo = new EventRepository(process.argv[2]);
    const id = process.argv[3];
    repo.appendMany([{ id, type: 'concurrent.test', executionId: 'exec-1', data: { tenantId: 'tenant-a' } }], { tenantId: 'tenant-a' });
  `);

  const workers = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, file, `event-${index}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-64 * 1024); });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`worker ${index} exited with ${code} (${signal || 'no signal'}): ${stderr}`)));
  })));
  const failures = workers.filter(result => result.status === 'rejected').map(result => result.reason.message);
  assert.deepEqual(failures, [], failures.join('\n'));

  const repo = new EventRepository(file, { executionRepository: seedExecution(dir) });
  const events = repo.findByExecutionId('exec-1', { tenantId: 'tenant-a' });
  assert.equal(events.length, 6);
  assert.deepEqual(new Set(events.map(event => event.id)), new Set(Array.from({ length: 6 }, (_, index) => `event-${index}`)));
});


// An ordinary atomic append replaces the file between opening and validating
// a read descriptor. Schedule that interleaving explicitly; use real writes
// and real fstat rather than fabricating an invalid stat result.
for (const operation of ['construct', 'read']) {
  test('event repository retries a detached descriptor during ' + operation, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-event-replaced-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'events.json');
    const executionRepository = seedExecution(dir);
    const writer = new EventRepository(file, { executionRepository });
    const reader = operation === 'read' ? new EventRepository(file, { executionRepository }) : null;
    const originalOpen = fs.openSync;
    const originalRead = fs.readSync;
    let detachedDescriptor;
    let intercepted = false;
    fs.openSync = function (target, flags, ...args) {
      if (detachedDescriptor !== undefined && target === file && typeof flags === 'number' &&
          (flags & fs.constants.O_NOFOLLOW)) {
        assert.throws(() => fs.fstatSync(detachedDescriptor), { code: 'EBADF' });
        detachedDescriptor = undefined;
      }
      const descriptor = originalOpen.call(this, target, flags, ...args);
      if (!intercepted && target === file && typeof flags === 'number' &&
          (flags & fs.constants.O_NOFOLLOW)) {
        intercepted = true;
        writer.appendMany([{ id: 'replacement-event', type: 'concurrent.test', executionId: 'exec-1',
          data: { tenantId: 'tenant-a' } }], { tenantId: 'tenant-a' });
        assert.equal(fs.fstatSync(descriptor, { bigint: true }).nlink, 0n);
        detachedDescriptor = descriptor;
      }
      return descriptor;
    };
    fs.readSync = function (descriptor, ...args) {
      assert.notEqual(descriptor, detachedDescriptor, 'must not read the detached file');
      return originalRead.call(this, descriptor, ...args);
    };
    try {
      const repository = reader || new EventRepository(file, { executionRepository });
      const events = repository.findByExecutionId('exec-1', { tenantId: 'tenant-a' });
      assert.equal(intercepted, true);
      assert.deepEqual(events.map(event => event.id), ['replacement-event']);
    } finally {
      fs.openSync = originalOpen;
      fs.readSync = originalRead;
    }
  });
}


test('event repository stops after one retry if the replacement is detached too', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-event-replaced-twice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.json');
  const writer = new EventRepository(file);
  const reader = new EventRepository(file);
  const originalOpen = fs.openSync;
  const detached = [];
  let writing = false;
  fs.openSync = function (target, flags, ...args) {
    const descriptor = originalOpen.call(this, target, flags, ...args);
    if (!writing && target === file && typeof flags === 'number' && (flags & fs.constants.O_NOFOLLOW)) {
      if (detached.length === 2) {
        fs.closeSync(descriptor);
        assert.fail('must not open a third descriptor');
      }
      writing = true;
      try {
        writer.appendMany([{ id: 'replace-' + detached.length, type: 'concurrent.test',
          executionId: 'exec-1', data: { tenantId: 'tenant-a' } }], { tenantId: 'tenant-a' });
        assert.equal(fs.fstatSync(descriptor, { bigint: true }).nlink, 0n);
        detached.push(descriptor);
      } finally {
        writing = false;
      }
    }
    return descriptor;
  };
  try {
    assert.throws(() => reader.read(), { code: 'EVENT_STORAGE_CORRUPT' });
    assert.equal(detached.length, 2);
    for (const descriptor of detached) assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
  } finally {
    fs.openSync = originalOpen;
  }
});

for (const [kind, expectedCode] of [
  ['hardlink', 'EVENT_STORAGE_CORRUPT'],
  ['symlink', 'EVENT_STORAGE_CORRUPT'],
  ['mode', 'EVENT_STORAGE_FILE_PERMISSIONS_INVALID'],
  ['owner', 'EVENT_STORAGE_FILE_OWNER_INVALID']
]) {
  test('event repository rejects invalid ' + kind + ' on retry', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-event-invalid-replacement-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'events.json');
    const writer = new EventRepository(file);
    const reader = new EventRepository(file);
    const originalOpen = fs.openSync;
    const originalFstat = fs.fstatSync;
    let intercepted = false;
    let opens = 0;
    let writing = false;
    let freshDescriptor;
    fs.openSync = function (target, flags, ...args) {
      const callerOpen = !writing && target === file && typeof flags === 'number' &&
        (flags & fs.constants.O_NOFOLLOW);
      if (callerOpen) opens++;
      const descriptor = originalOpen.call(this, target, flags, ...args);
      if (callerOpen) {
        if (intercepted) {
          freshDescriptor = descriptor;
        } else {
          intercepted = true;
          writing = true;
          try {
            writer.appendMany([{ id: 'replacement-event', type: 'concurrent.test',
              executionId: 'exec-1', data: { tenantId: 'tenant-a' } }], { tenantId: 'tenant-a' });
            assert.equal(fs.fstatSync(descriptor, { bigint: true }).nlink, 0n);
            const alternate = path.join(dir, 'fixture-alternate.json');
            if (kind === 'hardlink') fs.linkSync(file, alternate);
            if (kind === 'symlink') {
              fs.renameSync(file, alternate);
              fs.symlinkSync(alternate, file);
            }
            if (kind === 'mode') fs.chmodSync(file, 0o644);
          } finally {
            writing = false;
          }
        }
      }
      return descriptor;
    };
    if (kind === 'owner') {
      // Simulate a different uid on the fresh descriptor only; unprivileged
      // CI processes cannot chown a real fixture to another uid.
      fs.fstatSync = function (descriptor, ...args) {
        const stats = originalFstat.call(this, descriptor, ...args);
        if (descriptor === freshDescriptor) {
          Object.defineProperty(stats, 'uid', { value: BigInt(process.getuid()) + 1n });
        }
        return stats;
      };
    }
    try {
      assert.throws(() => reader.read(), { code: expectedCode });
      assert.equal(opens, 2, 'the replacement must actually be checked');
    } finally {
      fs.openSync = originalOpen;
      fs.fstatSync = originalFstat;
    }
  });
}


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
