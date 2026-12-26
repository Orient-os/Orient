'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ensureDirectory = require('../../filesystem/private-storage-directory');
const { ownScope, invariant } = require('../../../core/conversations/conversation-aggregate');
const { transact, MAX_BYTES } = require('../../../core/runtime/personal-workspace');
const { atomicWrite, boundedRead, syncDirectory, same, cleanTemps } = require('./private-json');
const DIRECTORY = 'personal-workspaces-v1';
function nameFor(scope) {
  return (
    createHash('sha256')
      .update(JSON.stringify([scope.tenantId, scope.userId]))
      .digest('hex') + '.json'
  );
}

function workspaceDirectory(directory, identity) {
  const s = fs.lstatSync(directory, { bigint: true });
  invariant(
    s.isDirectory() &&
      s.uid === BigInt(process.getuid()) &&
      (s.mode & 0o7777n) === 0o700n &&
      fs.realpathSync(directory) === directory &&
      (!identity || same(s, identity))
  );
  return s;
}

// A per-account sidecar under the same verified Runtime lifetime lock in
// both supported modes. No client string is used as a path component.
function createPersonalFiles(agentDirectory, verify) {
  const directory = path.join(agentDirectory, DIRECTORY);
  let identity, recovered = false;
  const check = () => {
    verify();
    identity = workspaceDirectory(directory, identity);
  };
  return (principal, body) => {
    const scope = ownScope(principal);
    verify();
    try {
      check();
    } catch (error) {
      if (error.code !== 'ENOENT' || identity) throw error;
      const decision = transact(scope, null, body);
      if (!decision.raw) return decision.result;
      verify();
      invariant(
        ensureDirectory(directory, { mode: 0o700, create: true, repairPermissions: false }) === directory
      );
      syncDirectory(agentDirectory);
      check();
    }
    // Only the first authenticated workspace access under the lifetime lock
    // can recover an earlier writer. Never serve or promote uncommitted bytes.
    if (!recovered) {
      cleanTemps(directory, check, { engineMarker: false, maxBytes: MAX_BYTES });
      check();
      recovered = true;
    }
    const file = path.join(directory, nameFor(scope));
    const previous = boundedRead(file, MAX_BYTES);
    check();
    const decision = transact(scope, previous?.raw ?? null, body);
    if (decision.raw !== undefined) atomicWrite(file, decision.raw, previous?.stat ?? null, check);
    check();
    return decision.result;
  };
}
module.exports = { createPersonalFiles, nameFor, DIRECTORY, workspaceDirectory };
