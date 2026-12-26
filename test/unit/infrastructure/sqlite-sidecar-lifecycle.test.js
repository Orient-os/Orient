'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const SqliteDatabase = require('../../../src/infrastructure/persistence/sqlite/sqlite-database');

const modulePath = require.resolve('../../../src/infrastructure/persistence/sqlite/sqlite-database');
const posix = process.platform !== 'win32' && typeof process.getuid === 'function';
const sleepWord = new Int32Array(new SharedArrayBuffer(4));

function assertFixtureFile(filePath, expected, mode) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    assert.equal(stats.isFile(), true);
    assert.equal(stats.mode & 0o777n, BigInt(mode));
    assert.equal(fs.readFileSync(fd, 'utf8'), expected);
  } finally { fs.closeSync(fd); }
}

function createEmptyFixture(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    assert.equal(stats.isFile(), true);
    assert.equal(stats.nlink, 1n);
    assert.equal(stats.mode & 0o777n, 0o600n);
    assert.equal(stats.size, 0n);
  } finally { fs.closeSync(fd); }
}

function waitFor(flag) {
  const deadline = performance.now() + 10000;
  while (!fs.existsSync(flag)) {
    if (performance.now() >= deadline) throw new Error('SQLite child did not reach gate: ' + flag);
    Atomics.wait(sleepWord, 0, 0, 5);
  }
}

const writer = [
  "const fs = require('node:fs'); const path = require('node:path');",
  "const [modulePath, filePath, mode] = process.argv.slice(1);",
  "const dir = path.dirname(filePath); let db;",
  "if (mode === 'legacy') {",
  "  db = new (require('node:sqlite').DatabaseSync)(filePath);",
  "  fs.chmodSync(filePath, 0o644);",
  "  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE marker(id INTEGER PRIMARY KEY); INSERT INTO marker VALUES(1)');",
  "} else { db = new (require(modulePath))(filePath); }",
  "fs.writeFileSync(path.join(dir, 'ready'), '');",
  "const deadline = performance.now() + 10000; const word = new Int32Array(new SharedArrayBuffer(4));",
  "while (!fs.existsSync(path.join(dir, 'close'))) {",
  "  if (performance.now() >= deadline) throw new Error('close gate timeout'); Atomics.wait(word, 0, 0, 5);",
  "}",
  "db.close(); fs.writeFileSync(path.join(dir, 'closed'), '');"
].join('\n');

async function withClosingWriter(mode, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-sidecar-race-'));
  const filePath = path.join(dir, 'orient.db');
  const child = spawn(process.execPath, ['-e', writer, modulePath, filePath, mode],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let childError = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { childError += chunk; });
  const exited = once(child, 'close');
  const release = () => fs.writeFileSync(path.join(dir, 'close'), '');
  try {
    waitFor(path.join(dir, 'ready'));
    assert.equal(fs.existsSync(filePath + '-wal'), true);
    await run(filePath, () => {
      release();
      waitFor(path.join(dir, 'closed'));
      assert.equal(fs.existsSync(filePath + '-wal'), false, 'real SQLite close must remove WAL');
    });
  } finally {
    release();
    const [code, signal] = await exited;
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(code, 0, childError || String(signal));
  }
}

test('optional legacy WAL disappearing after lstat does not prevent a real reopen', { skip: !posix }, async t => {
  await withClosingWriter('legacy', (filePath, closeWriter) => {
    const lstat = fs.lstatSync;
    let crossed = false;
    const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
      const stats = lstat.call(this, p, options);
      if (p === filePath + '-wal' && !crossed) {
        assert.equal(stats.mode & 0o777n, 0o644n);
        crossed = true;
        closeWriter();
      }
      return stats;
    });
    let db;
    try {
      db = new SqliteDatabase(filePath);
      assert.equal(crossed, true);
      assert.equal(db.query('SELECT id FROM marker')[0].id, 1);
      assert.equal(db.query('SELECT MAX(version) AS version FROM schema_migrations')[0].version, 2);
    } finally {
      mock.mock.restore();
      db?.close();
    }
  });
});

test('an observed optional WAL inode with zero links is rechecked after actual close', { skip: !posix }, async t => {
  await withClosingWriter('orient', (filePath, closeWriter) => {
    const lstat = fs.lstatSync;
    let crossed = false;
    const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
      if (p !== filePath + '-wal' || crossed) return lstat.call(this, p, options);
      crossed = true;
      // Resolve the actual inode once, rather than checking the name then
      // opening it. The other process can unlink but cannot change this fd.
      const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stats = fs.fstatSync(fd, { bigint: true });
        assert.equal(stats.isFile(), true);
        assert.equal(stats.nlink, 1n);
        closeWriter();
        // Model a filesystem lookup resolving the inode just before unlink.
        // This is a real fstat on that inode, not an invented link count.
        const unlinked = fs.fstatSync(fd, { bigint: true });
        assert.equal(unlinked.ino, stats.ino);
        assert.equal(unlinked.nlink, 0n);
        return unlinked;
      } finally { fs.closeSync(fd); }
    });
    let db;
    try {
      db = new SqliteDatabase(filePath);
      assert.equal(crossed, true);
      assert.equal(db.query('SELECT MAX(version) AS version FROM schema_migrations')[0].version, 2);
    } finally {
      mock.mock.restore();
      db?.close();
    }
  });
});

test('reappearing hard-linked sidecar is rejected after disappearance', { skip: !posix }, async t => {
  await withClosingWriter('orient', (filePath, closeWriter) => {
    const lstat = fs.lstatSync;
    const original = filePath + '-wal';
    const victim = path.join(path.dirname(filePath), 'external-inode');
    let crossed = false;
    const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
      if (p !== original || crossed) return lstat.call(this, p, options);
      crossed = true;
      const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stats = fs.fstatSync(fd, { bigint: true });
        assert.equal(stats.isFile(), true);
        assert.equal(stats.nlink, 1n);
        closeWriter();
        const unlinked = fs.fstatSync(fd, { bigint: true });
        assert.equal(unlinked.ino, stats.ino);
        assert.equal(unlinked.nlink, 0n);
        fs.writeFileSync(victim, 'do not touch', { mode: 0o644 });
        fs.linkSync(victim, original);
        return unlinked;
      } finally { fs.closeSync(fd); }
    });
    try {
      assert.throws(() => new SqliteDatabase(filePath), error => error.code === 'SQLITE_STORAGE_FILE_LINKS_INVALID');
      assert.equal(crossed, true);
      assertFixtureFile(victim, 'do not touch', 0o644);
    } finally { mock.mock.restore(); }
  });
});

test('sidecar substitution between lstat and permission repair never chmods a symlink target', { skip: !posix }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-sidecar-substitution-'));
  const filePath = path.join(dir, 'orient.db');
  const sidecar = filePath + '-wal';
  const victim = path.join(dir, 'victim');
  new SqliteDatabase(filePath).close();
  fs.writeFileSync(sidecar, 'old sidecar', { mode: 0o644 });
  fs.writeFileSync(victim, 'do not touch', { mode: 0o644 });
  const lstat = fs.lstatSync;
  let crossed = false;
  const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
    const stats = lstat.call(this, p, options);
    if (p === sidecar && !crossed) {
      crossed = true;
      fs.unlinkSync(sidecar);
      fs.symlinkSync(victim, sidecar);
    }
    return stats;
  });
  try {
    assert.throws(() => new SqliteDatabase(filePath));
    assert.equal(crossed, true);
    assertFixtureFile(victim, 'do not touch', 0o644);
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a previously observed database that disappears is not silently recreated', { skip: !posix }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-database-substitution-'));
  const filePath = path.join(dir, 'orient.db');
  const saved = path.join(dir, 'original.db');
  const db = new SqliteDatabase(filePath);
  db.close();
  const lstat = fs.lstatSync;
  let crossed = false;
  const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
    const stats = lstat.call(this, p, options);
    if (p === filePath && !crossed) {
      crossed = true;
      fs.renameSync(filePath, saved);
    }
    return stats;
  });
  try {
    assert.throws(() => new SqliteDatabase(filePath), error => error.code === 'SQLITE_STORAGE_FILE_MISSING');
    assert.equal(crossed, true);
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.existsSync(saved), true);
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checking secure SQLite sidecars does not release a live connection write lock', { skip: !posix }, () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-live-lock-'));
  const filePath = path.join(dir, 'orient.db');
  const db = new SqliteDatabase(filePath);
  const probe = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(process.argv[1]);",
    "try { db.exec('PRAGMA busy_timeout=0;BEGIN IMMEDIATE;'); db.exec('ROLLBACK;'); process.exitCode=0; }",
    "catch (error) { if (error.errcode === 5) process.exitCode=5; else throw error; }",
    "finally { db.close(); }"
  ].join('\n');
  const acquire = () => spawnSync(process.execPath, ['-e', probe, filePath], { encoding: 'utf8' });
  try {
    db.exec('BEGIN IMMEDIATE;');
    const before = acquire();
    assert.equal(before.status, 5, before.stderr);
    db.assertSidecarsSecure();
    const after = acquire();
    assert.equal(after.status, 5, after.stderr || 'a competing process acquired a live write lock');
    db.exec('ROLLBACK;');
    const released = acquire();
    assert.equal(released.status, 0, released.stderr);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated disappearance of a sidecar is bounded and classified separately', { skip: !posix }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-sidecar-repeat-'));
  const filePath = path.join(dir, 'orient.db');
  const sidecar = filePath + '-wal';
  new SqliteDatabase(filePath).close();
  createEmptyFixture(sidecar);
  const lstat = fs.lstatSync;
  let snapshots = 0;
  const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
    if (p !== sidecar) return lstat.call(this, p, options);
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      fs.unlinkSync(p);
      const unlinked = fs.fstatSync(fd, { bigint: true });
      assert.equal(unlinked.nlink, 0n);
      snapshots++;
      if (snapshots === 1) createEmptyFixture(p);
      return unlinked;
    } finally { fs.closeSync(fd); }
  });
  try {
    assert.throws(() => new SqliteDatabase(filePath), error => error.code === 'SQLITE_SIDECAR_DISAPPEARED');
    assert.equal(snapshots, 2, 'one initial observation and at most one fresh validation');
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unsafe mode on a live connection is rejected without repairing or losing its write lock', { skip: !posix }, () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-live-mode-'));
  const filePath = path.join(dir, 'orient.db');
  const db = new SqliteDatabase(filePath);
  const sidecar = filePath + '-shm';
  const probe = "const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);try{d.exec('PRAGMA busy_timeout=0;BEGIN IMMEDIATE;');d.exec('ROLLBACK;');}catch(e){if(e.errcode===5)process.exitCode=5;else throw e;}finally{d.close();}";
  try {
    db.exec('BEGIN IMMEDIATE;');
    fs.chmodSync(sidecar, 0o644);
    assert.throws(() => db.assertSidecarsSecure(), error => error.code === 'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID');
    assert.equal(fs.statSync(sidecar).mode & 0o777, 0o644);
    assert.equal(spawnSync(process.execPath, ['-e', probe, filePath]).status, 5);
  } finally {
    fs.chmodSync(sidecar, 0o600);
    db.exec('ROLLBACK;');
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second connection in the same process cannot repair an unsafe live database mode', { skip: !posix }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-second-connection-'));
  const filePath = path.join(dir, 'orient.db');
  const first = new SqliteDatabase(filePath);
  let second;
  try {
    fs.chmodSync(filePath, 0o644);
    assert.throws(() => { second = new SqliteDatabase(filePath); },
      error => error.code === 'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID');
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o644);
  } finally {
    second?.close();
    fs.chmodSync(filePath, 0o600);
    first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a replaced regular sidecar inode cannot inherit a prior permission decision', { skip: !posix }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-regular-substitution-'));
  const filePath = path.join(dir, 'orient.db');
  const sidecar = filePath + '-wal';
  const old = path.join(dir, 'original-wal');
  new SqliteDatabase(filePath).close();
  fs.writeFileSync(sidecar, 'old sidecar', { mode: 0o644 });
  const lstat = fs.lstatSync;
  let crossed = false;
  const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
    const stats = lstat.call(this, p, options);
    if (p === sidecar && !crossed) {
      crossed = true;
      fs.renameSync(sidecar, old);
      fs.writeFileSync(sidecar, 'replacement', { mode: 0o644 });
    }
    return stats;
  });
  try {
    assert.throws(() => new SqliteDatabase(filePath), error => error.code === 'SQLITE_STORAGE_FILE_INODE_CHANGED');
    assert.equal(crossed, true);
    assertFixtureFile(sidecar, 'replacement', 0o644);
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a foreign owner snapshot is rejected without permission repair', { skip: !posix }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-foreign-owner-'));
  const filePath = path.join(dir, 'orient.db');
  const sidecar = filePath + '-wal';
  new SqliteDatabase(filePath).close();
  fs.writeFileSync(sidecar, 'untrusted sidecar', { mode: 0o644 });
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', function (p, options) {
    const stats = lstat.call(this, p, options);
    // Identity-only injection because ordinary test users cannot chown to another UID.
    if (p === sidecar) stats.uid = BigInt(process.getuid()) + 1n;
    return stats;
  });
  try {
    assert.throws(() => new SqliteDatabase(filePath), error => error.code === 'SQLITE_STORAGE_FILE_OWNER_INVALID');
    assert.equal(fs.statSync(sidecar).mode & 0o777, 0o644);
  } finally {
    mock.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux rechecks a closing WAL after the parent directory read observes unlink completion',
  { skip: process.platform !== 'linux' }, async t => {
    await withClosingWriter('orient', (filePath, closeWriter) => {
      const wal = filePath + '-wal';
      const parent = path.dirname(wal);
      const lstat = fs.lstatSync, open = fs.opendirSync;
      let detached, directoryRead = false, staleLookups = 0;
      // Model the dentry still resolving to the same zero-link inode until
      // directory iteration synchronizes with the other process's unlink.
      // The writer and the detached inode are real. No live SQLite handle
      // in this process owns any descriptor when the writer is released.
      const statMock = t.mock.method(fs, 'lstatSync', function (name, options) {
        if (name !== wal || directoryRead) return lstat.call(this, name, options);
        if (!detached) {
          const fd = fs.openSync(wal, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try {
            const original = fs.fstatSync(fd, { bigint: true });
            closeWriter();
            detached = fs.fstatSync(fd, { bigint: true });
            assert.equal(detached.ino, original.ino);
            assert.equal(detached.nlink, 0n);
          } finally { fs.closeSync(fd); }
        }
        staleLookups++;
        return detached;
      });
      const openMock = t.mock.method(fs, 'opendirSync', function (name, options) {
        const dir = open.call(this, name, options);
        if (name === parent && detached) {
          const read = dir.readSync.bind(dir);
          t.mock.method(dir, 'readSync', () => {
            const entry = read();
            directoryRead = true;
            return entry;
          });
        }
        return dir;
      });
      let db;
      try {
        db = new SqliteDatabase(filePath);
        assert.equal(staleLookups, 1);
        assert.equal(directoryRead, true);
        assert.equal(db.query('SELECT MAX(version) AS version FROM schema_migrations')[0].version, 2);
        assert.equal(db.query('PRAGMA integrity_check')[0].integrity_check, 'ok');
      } finally {
        openMock.mock.restore();
        statMock.mock.restore();
        db?.close();
      }
    });
  });

test('a failed directory read aborts sidecar recovery and closes the directory',
  { skip: process.platform !== 'linux' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-unlink-'));
    const filePath = path.join(dir, 'orient.db');
    new SqliteDatabase(filePath).close();
    const wal = filePath + '-wal';
    createEmptyFixture(wal);
    const original = fs.lstatSync, open = fs.opendirSync;
    let closed = 0, seen = 0;
    const failure = Object.assign(new Error('directory read failed'), { code: 'EIO' });
    const statMock = t.mock.method(fs, 'lstatSync', function (name, options) {
      const stat = original.call(this, name, options);
      if (name === wal && seen === 0) {
        seen++;
        fs.unlinkSync(wal);
      }
      return stat;
    });
    const openMock = t.mock.method(fs, 'opendirSync', function (name, options) {
      const directory = open.call(this, name, options);
      if (name === dir && seen) {
        const close = directory.closeSync.bind(directory);
        t.mock.method(directory, 'readSync', () => { throw failure; });
        t.mock.method(directory, 'closeSync', () => { close(); closed++; });
      }
      return directory;
    });
    let db;
    try {
      assert.throws(() => { db = new SqliteDatabase(filePath); }, error => error === failure);
      assert.equal(closed, 1);
    } finally {
      db?.close();
      openMock.mock.restore();
      statMock.mock.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
