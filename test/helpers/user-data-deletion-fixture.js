'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scryptSync } = require('node:crypto');
const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');

const password = 'fixture owner passphrase 428';

function fixture(t, persistenceMode = 'json') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-deletion-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repoRoot = path.join(directory, 'installation');
  const ownerDataRoot = path.join(repoRoot, 'owner');
  const agentDataDirectory = path.join(repoRoot, 'data', 'agent');
  const dataFile = path.join(repoRoot, 'data', 'memories.json');
  for (const directory of [ownerDataRoot, agentDataDirectory]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const write = (directory, name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value) + '\n', { mode: 0o600 });
  const read = (directory, name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const salt = Buffer.alloc(16, 9);
  write(ownerDataRoot, 'owner.json', {
    version: 1, username: 'Admin', email: 'owner@example.test', mustChangePassword: false,
    passwordHash: scryptSync(password, salt, 64).toString('hex') + ':' + salt.toString('hex'),
    sessions: [{
      digest: 'a'.repeat(64), csrfToken: 'b'.repeat(43), expiresAt: Date.now() + 60_000,
      sessionId: 'a28d2021-ac67-4d80-b1dc-98474ec2494e'
    }],
    loginFailures: []
  });
  fs.writeFileSync(path.join(ownerDataRoot, 'owner.json.lockout-key'), Buffer.alloc(32, 7), { mode: 0o600 });
  write(repoRoot, 'backup.json', [{ note: 'retained backup fixture' }]);
  return {
    repoRoot, ownerDataRoot, agentDataDirectory, write, read,
    actionAudit: new ActionAuditLedger(path.join(directory, 'audit', 'agent-actions.jsonl')),
    config: { persistenceMode, agentDataDirectory, dataFile, defaultTenantId: 'tenant-a' }
  };
}

module.exports = { fixture, password };
