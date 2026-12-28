'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { constants: flags } = fs;
const bigint = { bigint: true };
const identity = ['dev', 'ino', 'uid', 'mode'];
const stable = [...identity, 'nlink', 'size', 'mtimeNs', 'ctimeNs'];

function requireStable(ok) {
  if (!ok) throw new Error('Evidence storage unavailable');
}

function compare(before, after, fields = stable) {
  requireStable(before && after && fields.every(field =>
    typeof before[field] === 'bigint' && before[field] === after[field]));
}

function lookup(name) {
  try {
    return fs.lstatSync(name, bigint);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readBytes(fd, size, cap) {
  const buffer = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const n = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
    if (!n) break;
    offset += n;
  }
  requireStable(offset === size && offset <= cap);
  return buffer.subarray(0, offset);
}

// Walk from / one component at a time. The only followed links are the
// kernel's references to directory descriptors retained by this request.
function openEvidence() {
  const descriptors = [];
  const directories = [];
  const entries = [];
  let parent;
  let uid;

  function open(name, extra) {
    const fd = fs.openSync(name, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | extra);
    descriptors.push(fd);
    return fd;
  }

  function pin(directory) {
    requireStable(process.platform === 'linux' && typeof process.getuid === 'function' &&
      [flags.O_DIRECTORY, flags.O_NOFOLLOW, flags.O_NONBLOCK].every(v => Number.isInteger(v) && v > 0) &&
      path.isAbsolute(directory) && directory !== '/' && path.resolve(directory) === directory);
    uid = BigInt(process.getuid());
    const components = directory.split('/');
    for (const [index, component] of components.entries()) {
      const name = index === 0 ? '/' : parent + '/' + component;
      const fd = open(name, flags.O_DIRECTORY);
      const stat = fs.fstatSync(fd, bigint);
      const leaf = index === components.length - 1;
      requireStable(stat.isDirectory() && (stat.uid === uid || stat.uid === 0n));
      if (leaf) requireStable(stat.uid === uid && (stat.mode & 0o7777n) === 0o700n);
      else requireStable((stat.mode & 0o022n) === 0n || (stat.mode & 0o1000n) !== 0n);
      directories.push({ name, fd, stat, leaf });
      parent = '/proc/self/fd/' + fd;
      compare(stat, fs.statSync(parent, bigint), identity);
    }
  }

  function read(basename, limit) {
    const name = parent + '/' + basename;
    const stat = lookup(name);
    const entry = { name, stat };
    entries.push(entry);
    if (!stat) return { state: 'absent' };
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== uid || (stat.mode & 0o7777n) !== 0o600n) {
      return { state: 'rejected', reason: 'file_policy' };
    }
    if (stat.size > BigInt(limit)) return { state: 'rejected', reason: 'size' };
    entry.fd = open(name, 0);
    const opened = fs.fstatSync(entry.fd, bigint);
    compare(stat, opened);
    requireStable(opened.isFile());
    const bytes = readBytes(entry.fd, Number(opened.size), limit);
    compare(opened, fs.fstatSync(entry.fd, bigint));
    return { bytes };
  }

  function verify() {
    for (const { name, stat, fd } of entries) {
      if (fd !== undefined) compare(stat, fs.fstatSync(fd, bigint));
      if (stat) compare(stat, lookup(name));
      else requireStable(lookup(name) === null);
    }
    for (const { name, fd, stat, leaf } of directories) {
      // Concurrent unrelated changes under /tmp do not alter its identity.
      const fields = leaf ? stable : identity;
      compare(stat, fs.fstatSync(fd, bigint), fields);
      compare(stat, lookup(name), fields);
    }
  }

  function close() {
    let ok = true;
    for (const fd of descriptors.reverse()) {
      try { fs.closeSync(fd); } catch { ok = false; }
    }
    return ok;
  }
  return { pin, read, verify, close };
}

module.exports = { openEvidence };
