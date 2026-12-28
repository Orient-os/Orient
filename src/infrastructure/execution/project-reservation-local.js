'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const ensurePrivateStorageDirectory = require('../filesystem/private-storage-directory');
const { verifyRuntimeMaintenanceLock } = require('../backup/maintenance-lock');
const IdempotencyRepository = require('../persistence/json/idempotency.repository');
const { openEvidence } = require('./project-evidence-files');
const { parseRecord, requireStorage, encode, object } = require('./project-reservation-values');

const roots = new WeakMap();
const flags = fs.constants;
const bigint = { bigint: true };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const filename = 'idempotency.json';

function directoryOf(repoRoot) {
  requireStorage(process.platform === 'linux' && path.isAbsolute(repoRoot) &&
    path.resolve(repoRoot) === repoRoot && repoRoot !== '/');
  return path.join(repoRoot, 'data', 'agent');
}

// Explicit application initialization only. Never repair a request's source.
function initializeReservationJson(repoRoot) {
  const dir = directoryOf(repoRoot);
  for (const part of [repoRoot, path.dirname(dir), dir]) {
    const info = fs.lstatSync(part, { throwIfNoEntry: false });
    if (info) requireStorage(info.isDirectory() && fs.realpathSync(part) === part &&
      info.uid === process.getuid() && (info.mode & 0o7022) === 0);
  }
  requireStorage(ensurePrivateStorageDirectory(dir, { repairPermissions: true }) === dir);
  const repo = new IdempotencyRepository(path.join(dir, filename));
  const fd = fs.openSync(dir, flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const info = fs.lstatSync(repo.filePath);
    requireStorage(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      (info.mode & 0o7777) === 0o600);
    fs.fsyncSync(fd);
    return repo;
  } finally { fs.closeSync(fd); }
}

function bindDirectory(source) {
  const { maintenanceLock, repoRoot, db, repo, filePath, maxBytes } = source;
  const dir = directoryOf(repoRoot);
  const json = source.kind === 'json';
  function check() {
    requireStorage(verifyRuntimeMaintenanceLock(maintenanceLock, repoRoot) &&
      ensurePrivateStorageDirectory(dir, { create: false }) === dir);
    if (json) {
      requireStorage(filePath === path.join(dir, filename) && repo.filePath === filePath &&
        repo.lockPath === filePath + '.lock' && Number.isSafeInteger(maxBytes) &&
        maxBytes > 0 && maxBytes <= 256 * 1024 * 1024);
    } else {
      requireStorage(db.filePath === path.join(dir, 'orient.db') && db.connection === connection);
      db.assertStorageSecure();
    }
    return fs.lstatSync(dir, bigint);
  }
  const connection = db?.connection;
  if (!roots.has(maintenanceLock)) roots.set(maintenanceLock, check());
  const original = roots.get(maintenanceLock);
  return function guard(work) {
    requireStorage(same(original, check()));
    const fd = fs.openSync(dir, flags.O_DIRECTORY | flags.O_NOFOLLOW);
    function verify() {
      requireStorage(same(original, fs.fstatSync(fd, bigint)) && same(original, check()));
    }
    try {
      verify();
      const result = work(verify, fd, dir);
      verify();
      return result;
    } finally { fs.closeSync(fd); }
  };
}

function read(dir, limit) {
  const files = openEvidence();
  try {
    files.pin(dir);
    const { bytes } = files.read(filename, limit);
    requireStorage(bytes);
    files.verify();
    return bytes;
  } finally { requireStorage(files.close()); }
}

function publish(fd, bytes, verify) {
  const prefix = '/proc/self/fd/' + fd + '/';
  const temp = prefix + filename + '.tmp.' + randomUUID();
  const file = fs.openSync(temp, flags.O_CREAT | flags.O_EXCL | flags.O_WRONLY | flags.O_NOFOLLOW, 0o600);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(file, bytes);
      fs.fsyncSync(file);
      verify();
      const stat = fs.fstatSync(file, bigint);
      requireStorage(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o7777n) === 0o600n &&
        same(stat, fs.lstatSync(temp, bigint)));
      fs.renameSync(temp, prefix + filename);
      renamed = true;
      fs.fsyncSync(fd);
      requireStorage(same(stat, fs.lstatSync(prefix + filename, bigint)));
    } finally { fs.closeSync(file); }
  } finally {
    if (!renamed) fs.unlinkSync(temp);
  }
}

function jsonTransaction(source, guard, authorize, request, decide) {
  const { repo, maxBytes } = source;
  const key = request.scope.operationId;
  return guard((verify, fd, dir) => repo.withLock(() => {
    try {
      verify();
      const grant = authorize(request);
      const bytes = read(dir, maxBytes);
      const records = parseRecord(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes));
      const exists = Object.hasOwn(records, key);
      requireStorage(!exists || object(records[key]));
      const decision = decide(exists ? records[key] : null, grant);
      if (decision.next) {
        encode(decision.next);
        records[key] = decision.next;
        const updated = Buffer.from(JSON.stringify(records) + '\n');
        requireStorage(updated.length <= maxBytes);
        publish(fd, updated, () => {
          requireStorage(read(dir, maxBytes).equals(bytes));
          verify();
        });
      } else if (decision.kind === 'already_committed') {
        // A prior rename may have lost its directory sync acknowledgement.
        fs.fsyncSync(fd);
      }
      verify();
      return decision;
    } catch {
      // withLock interprets EEXIST as contention. Never repeat a failed callback.
      throw new Error('Reservation unavailable');
    }
  }));
}

module.exports = { bindDirectory, jsonTransaction, initializeReservationJson };
