'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readRegularFile, MAX_RAW_BYTES } = require('../backup/data-export-service');

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

const ownRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function bytes(value) {
  const encoded = Buffer.from(JSON.stringify(value) + '\n');
  if (encoded.length > MAX_RAW_BYTES) {
    fail('DATA_DELETE_SOURCE_TOO_LARGE', 'Deletion output exceeds the verified storage size limit');
  }
  return encoded;
}
const digest = contents => contents === null ? null : createHash('sha256').update(contents).digest('hex');
const read = file => readRegularFile(file, MAX_RAW_BYTES, false);

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readJson(contents) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(contents)); }
  catch { fail('DATA_DELETE_RECORD_INVALID', 'A deletion source has invalid JSON'); }
}

function ownership(claims) {
  const provided = claims.filter(id => id !== undefined && id !== null);
  if (!provided.length || provided.some(id => typeof id !== 'string' || !id.trim() || id !== provided[0])) {
    fail('DATA_DELETE_OWNERSHIP_UNPROVEN', 'A record has missing or contradictory tenant ownership');
  }
  return provided[0];
}

function writeDurably(file, contents) {
  const directory = path.dirname(file);
  if (contents === null) {
    fs.unlinkSync(file);
    syncDirectory(directory);
    return;
  }
  const staged = file + '.orient-delete-stage';
  if (read(staged) !== null) fs.unlinkSync(staged);
  const fd = fs.openSync(staged, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(staged, file);
  syncDirectory(directory);
}

function byTenant(readClaims, shape) {
  return (contents, scope, references) => {
    const value = readJson(contents);
    if (shape === 'array' ? !Array.isArray(value) : !ownRecord(value)) {
      fail('DATA_DELETE_RECORD_INVALID', 'A deletion source has an unexpected record layout');
    }
    const entries = Object.entries(value);
    const retained = entries.filter(([key, row]) => {
      if (!ownRecord(row)) fail('DATA_DELETE_RECORD_INVALID', 'A deletion source contains an invalid record');
      return scope.kind === 'tenant' && ownership(readClaims(row, key, references)) !== scope.tenantId;
    });
    const removed = entries.length - retained.length;
    const remaining = shape === 'array' ? retained.map(([, row]) => row) : Object.fromEntries(retained);
    return { removed, contents: removed ? bytes(remaining) : contents };
  };
}

const executionClaims = row => [row.tenantId, row.metadata?.tenantId];
const removeFile = () => ({ removed: 1, contents: null });

function fileTargets({ config, ownerDataRoot, scope }) {
  const root = config.agentDataDirectory;
  const entries = new Map();
  const add = (id, file, transform) => entries.set(id, { file, transform });
  const addAgent = (name, transform) => add('agent/' + name, path.join(root, name), transform);
  const addOwner = (name, transform) => add('owner/' + name, path.join(ownerDataRoot, name), transform);
  addOwner('owner.json', (contents, selected) => {
    const owner = readJson(contents);
    if (!ownRecord(owner) || !Array.isArray(owner.sessions) || !Array.isArray(owner.loginFailures)) {
      fail('DATA_DELETE_RECORD_INVALID', 'Owner session data has an invalid layout');
    }
    const removed = owner.sessions.length + (selected.kind === 'all' ? owner.loginFailures.length : 0);
    return { removed, contents: removed ? bytes({
      ...owner, sessions: [], loginFailures: selected.kind === 'all' ? [] : owner.loginFailures
    }) : contents };
  });

  if (config.persistenceMode === 'json') {
    const related = readClaims => (row, _key, references) => [...readClaims(row), references.get(row.executionId)];
    addAgent('approvals.json', byTenant(related(row => [row.tenantId, row.metadata?.tenantId]), 'object'));
    addAgent('idempotency.json', byTenant(related(row => [row.tenantId]), 'object'));
    addAgent('checkpoints.json', byTenant(related(row => executionClaims(row.snapshot || {})), 'object'));
    addAgent('events.json', byTenant(related(row => [row.data?.tenantId]), 'array'));
    addAgent('executions.json', byTenant(executionClaims, 'array'));
  }
  if (config.persistenceMode !== 'sqlite') {
    add('data/memories.json', config.dataFile, byTenant(row => [row.tenantId], 'array'));
    addAgent('memory-audit.json', byTenant(row => [row.tenantId], 'array'));
  }
  if (scope.kind === 'all') {
    addOwner('users.json', byTenant(() => [], 'array'));
    addOwner('owner-chat-conversation.json', removeFile);
    addOwner('owner-work-profile.json', removeFile);
    addAgent('provider-consent.json', removeFile);
    addAgent('provider-models.json', removeFile);
    for (const [directory, name, register] of [
      [root, 'access-audit.jsonl', addAgent], [ownerDataRoot, 'server-activity.jsonl', addOwner]
    ]) {
      register(name, removeFile);
      for (const filename of fs.readdirSync(directory)) {
        if (filename.startsWith(name + '.') && /^[1-9][0-9]*$/.test(filename.slice(name.length + 1))) {
          register(filename, removeFile);
        }
      }
    }
  }
  const { DIRECTORY, nameFor, workspaceDirectory } = require('../persistence/conversations/personal-files');
  const { isJsonTemp, inspect, verifyExpected } = require('../persistence/conversations/private-json');
  const { MAX_BYTES } = require('../../core/runtime/personal-workspace');
  const prefix = 'agent/' + DIRECTORY + '/';
  const workspaceFile = /^[a-f0-9]{64}\.json$/;
  const workspaces = path.join(root, DIRECTORY);
  const workspaceOwner = (name, contents) => {
    const row = readJson(contents);
    const tenantId = ownership([row?.tenantId]);
    if (row?.version !== 1 || typeof row.userId !== 'string' || !row.userId || nameFor(row) !== name) {
      fail('DATA_DELETE_OWNERSHIP_UNPROVEN', 'Workspace identity could not be verified');
    }
    return tenantId;
  };
  const addWorkspace = name => addAgent(DIRECTORY + '/' + name, (contents, selected) => {
    const tenant = workspaceOwner(name, contents);
    return selected.kind === 'all' || selected.tenantId === tenant ? removeFile() : { removed: 0, contents };
  });

  let identity;
  try { identity = workspaceDirectory(workspaces); }
  catch (error) {
    if (error.code !== 'ENOENT') fail('DATA_DELETE_RECORD_INVALID', 'Workspace directory is unsafe');
  }
  if (identity) {
    // This inventory runs only after the offline owner password check. Give
    // the operator a leaf name, never a path, target, contents or raw terminal
    // escapes. Preserve non-UTF-8 names without conflating distinct entries.
    const names = fs.readdirSync(workspaces, { encoding: 'buffer' }).map(bytes => {
      const name = bytes.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(bytes))
        fail('DATA_DELETE_RECOVERY_REQUIRED', 'Unrecognized workspace filename (hex) ' + bytes.toString('hex'));
      return name;
    });
    // Journal abandoned writes before the committed workspaces. A retry can
    // still bind a torn write to its committed sibling until the temp is gone.
    for (const name of names) {
      if (workspaceFile.test(name)) continue;
      if (!isJsonTemp(name)) fail('DATA_DELETE_RECOVERY_REQUIRED',
        'Unrecognized workspace recovery artifact (URL-encoded) ' + encodeURIComponent(name));
      const file = path.join(workspaces, name);
      let original;
      try { original = inspect(file); }
      catch { fail('DATA_DELETE_RECORD_INVALID', 'Unsafe workspace staging file ' + name); }
      if (original.size > BigInt(MAX_BYTES)) fail('DATA_DELETE_RECORD_INVALID', 'Workspace staging file exceeds quota ' + name);
      const committed = name.slice(0, name.indexOf('.tmp.'));
      const transform = (contents, selected) => {
        if (selected.kind === 'all') return removeFile();
        // Every readable identity must agree with the file name. Only a
        // torn write may fall back to its independently verified sibling.
        let tenant;
        try { tenant = workspaceOwner(committed, contents); }
        catch (error) {
          if (error.code !== 'DATA_DELETE_RECORD_INVALID') throw error;
          const stable = read(path.join(workspaces, committed));
          if (stable === null) fail('DATA_DELETE_RECOVERY_REQUIRED',
            'First workspace save was interrupted. Open the personal workspace in the Runtime, stop it and retry.');
          tenant = workspaceOwner(committed, stable);
        }
        return selected.tenantId === tenant ? removeFile() : { removed: 0, contents };
      };
      const beforeWrite = () => {
        try {
          workspaceDirectory(workspaces, identity);
          verifyExpected(file, original);
        } catch {
          fail('DATA_DELETE_PLAN_DIVERGED', 'Workspace staging identity changed after inspection');
        }
      };
      entries.set(prefix + name, { file, transform, beforeWrite });
    }
    workspaceDirectory(workspaces, identity);
    for (const name of names) if (workspaceFile.test(name)) addWorkspace(name);
  }
  const receipts = path.join(root, 'project-operation-receipts');
  let names = [];
  try {
    if (!fs.lstatSync(receipts).isDirectory()) fail('DATA_DELETE_RECORD_INVALID', 'Receipt storage is unsafe');
    names = fs.readdirSync(receipts);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const addReceipt = name => addAgent('project-operation-receipts/' + name, (contents, selected) => {
    const row = readJson(contents);
    const tenantId = ownership([row?.tenantId]);
    if (typeof row?.operationId !== 'string' || !row.operationId ||
        !name.startsWith(digest(Buffer.from(tenantId + '\0' + row.operationId)) + '.json')) {
      fail('DATA_DELETE_OWNERSHIP_UNPROVEN', 'A project receipt does not match its tenant and operation identity');
    }
    return selected.kind === 'all' || selected.tenantId === tenantId ? removeFile() : { removed: 0, contents };
  });
  for (const name of names) {
    if (/^[a-f0-9]{64}\.json(?:\.intent\.json)?$/.test(name)) addReceipt(name);
    else if (!name.endsWith('.orient-delete-stage')) fail('DATA_DELETE_RECOVERY_REQUIRED', 'Project receipt recovery must complete before deletion');
  }
  return {
    entries,
    resolve(id) {
      if (!entries.has(id)) {
        if (id.startsWith(prefix)) {
          const workspace = id.slice(prefix.length);
          if (workspaceFile.test(workspace)) addWorkspace(workspace);
          // A journal may name a temp already removed before interruption.
          // A name absent from the verified inventory cannot authorize a write.
          if (isJsonTemp(workspace)) addAgent(DIRECTORY + '/' + workspace, () =>
            fail('DATA_DELETE_PLAN_DIVERGED', 'A removed staging file reappeared'));
        }
        const name = id.slice('agent/project-operation-receipts/'.length);
        if (id.startsWith('agent/project-operation-receipts/') && /^[a-f0-9]{64}\.json(?:\.intent\.json)?$/.test(name)) addReceipt(name);
        for (const [prefix, register] of [['agent/access-audit.jsonl', addAgent], ['owner/server-activity.jsonl', addOwner]]) {
          if (scope.kind === 'all' && id.startsWith(prefix + '.') && /^[1-9][0-9]*$/.test(id.slice(prefix.length + 1))) {
            register(id.slice(id.indexOf('/') + 1), removeFile);
          }
        }
      }
      if (!entries.has(id)) fail('DATA_DELETE_PLAN_INVALID', 'Deletion plan refers to an unknown store');
      return entries.get(id);
    }
  };
}

function references(targets, scope) {
  const result = new Map();
  const executions = targets.entries.get('agent/executions.json');
  if (scope.kind === 'all' || !executions) return result;
  const contents = read(executions.file);
  if (contents === null) return result;
  const rows = readJson(contents);
  if (!Array.isArray(rows)) fail('DATA_DELETE_RECORD_INVALID', 'Executions have an unexpected record layout');
  for (const row of rows) {
    if (typeof row?.executionId !== 'string' || !row.executionId || result.has(row.executionId)) {
      fail('DATA_DELETE_OWNERSHIP_UNPROVEN', 'An execution has missing or duplicate identity');
    }
    result.set(row.executionId, ownership(executionClaims(row)));
  }
  return result;
}

module.exports = { fail, read, readJson, bytes, digest, ownership, writeDurably, fileTargets, references };
