'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { QUOTA_BYTES, invariant } = require('../../../core/conversations/conversation-aggregate');

function same(left, right) { return left.dev === right.dev && left.ino === right.ino; }
function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function isPrivateFile(stat) {
  return stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o7777n) === 0o600n;
}
function inspect(file, required = true) {
  try {
    const stat = fs.lstatSync(file, { bigint:true });
    invariant(isPrivateFile(stat));
    return stat;
  } catch (error) {
    if (!required && error.code === 'ENOENT') return null;
    throw error;
  }
}
function boundedRead(file, maxBytes = QUOTA_BYTES, required = false) {
  const initial = inspect(file, required);
  if (!initial) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd,{bigint:true});
    invariant(same(initial,before) && before.size <= BigInt(maxBytes));
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd,bytes,used,bytes.length-used,null);
      if (count === 0) break;
      used += count;
    }
    const after = fs.fstatSync(fd,{bigint:true}), named = inspect(file);
    invariant(same(before,after) && same(after,named) && after.nlink === 1n &&
      after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs &&
      used === Number(before.size) && used <= maxBytes);
    // TextDecoder rejects invalid UTF-8; Buffer.toString would replace bytes.
    return { raw:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,used)), stat:named };
  } finally { fs.closeSync(fd); }
}
function verifyExpected(file, expected) {
  const current = inspect(file,false);
  invariant(expected === null ? current === null : current !== null && same(expected,current) &&
    current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs && current.size === expected.size);
}
function atomicWrite(file, raw, expected, verify) {
  const temp = file + '.tmp.' + crypto.randomUUID();
  let fd, created, renamed = false;
  try {
    verify();
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW, 0o600);
    created = fs.fstatSync(fd,{bigint:true});
    invariant(created.isFile() && created.nlink === 1n && created.uid === BigInt(process.getuid()) &&
      (created.mode & 0o7777n) === 0o600n);
    fs.writeFileSync(fd,raw,'utf8');
    fs.fsyncSync(fd);
    const written = fs.fstatSync(fd,{bigint:true});
    invariant(same(created,written) && written.size === BigInt(Buffer.byteLength(raw,'utf8')) && written.nlink === 1n);
    fs.closeSync(fd); fd = undefined;
    verify();
    verifyExpected(file,expected);
    invariant(same(written,inspect(temp)));
    fs.renameSync(temp,file);
    renamed = true;
    invariant(same(written,inspect(file)));
    syncDirectory(path.dirname(file));
    verify();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created && !renamed) {
      const current = inspect(temp,false);
      if (current && same(current,created)) {
        fs.unlinkSync(temp);
        syncDirectory(path.dirname(file));
      }
    }
  }
}
function scopeFile(root,scope) {
  const digest = crypto.createHash('sha256').update(JSON.stringify([scope.tenantId,scope.userId])).digest('hex');
  return path.join(root,digest+'.json');
}
function isJsonTemp(name) {
  return /^[a-f0-9]{64}\.json\.tmp\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name);
}
function cleanTemps(root,verify,{workspace=null,maxBytes=QUOTA_BYTES}={}) {
  // Conversation recovery checks the entire store. Workspace recovery is
  // optional and limited to one server-derived account under the same lock.
  // Defer the whole account's cleanup on suspicious staging metadata. Never
  // soften checks on committed data, directory identity, lock loss or a swap.
  const candidates=[];
  for (const name of workspace ? workspace.names : fs.readdirSync(root)) {
    if (workspace) {
      invariant(name.startsWith(workspace.file + '.tmp.'));
      if (!isJsonTemp(name)) return;
    } else {
      if (name === 'engine' || /^[a-f0-9]{64}\.json$/.test(name)) continue;
      invariant(isJsonTemp(name));
    }
    verify();
    const file=path.join(root,name);
    // The workspace index may predate this account's first access. A name
    // absent at first inspection is stale. Once seen, verifyExpected still
    // requires that exact file before unlink, including for workspaces.
    const previous=fs.lstatSync(file,{bigint:true,throwIfNoEntry:!workspace});
    if (workspace && previous === undefined) continue;
    const safe=isPrivateFile(previous) && previous.size <= BigInt(maxBytes);
    if (workspace && !safe) return;
    invariant(safe);
    candidates.push({file,previous});
  }
  for(const {file,previous} of candidates){
    verify();
    verifyExpected(file,previous);
    fs.unlinkSync(file);
    syncDirectory(root);
  }
}

class JsonConversationAdapter {
  constructor(root,verify) { this.root=root; this.verify=verify; cleanTemps(root,verify); }
  read(scope) {
    this.verify();
    const existing=boundedRead(scopeFile(this.root,scope));
    this.verify();
    return {raw:existing?.raw??null,revision:null};
  }
  transact(scope, operation) {
    this.verify();
    const file=scopeFile(this.root,scope);
    const existing=boundedRead(file);
    const decision=operation(existing?.raw??null,null);
    if (decision.raw !== undefined) {
      atomicWrite(file,decision.raw,existing?.stat??null,this.verify);
    }
    return decision.result;
  }
  close() {}
}
module.exports = { JsonConversationAdapter, boundedRead, atomicWrite, syncDirectory, inspect, same, isJsonTemp, cleanTemps, verifyExpected };
