'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scryptSync } = require('node:crypto');

const password = 'fixture owner passphrase 428';

function fixture(t, persistenceMode = 'json') {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-deletion-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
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
  write(repoRoot, 'backup.json', [{ note: 'retained backup fixture' }]);
  return {
    repoRoot, ownerDataRoot, agentDataDirectory, write, read,
    config: { persistenceMode, agentDataDirectory, dataFile, defaultTenantId: 'tenant-a' }
  };
}

function run(options) {
  return require('../../../src/infrastructure/data-maintenance/user-data-deletion').deleteUserData(options);
}

const tenant = { kind: 'tenant', tenantId: 'tenant-a' };
const authorize = { scope: tenant, password, confirmation: 'DELETE:tenant-a' };

test('tenant deletion proves ownership, revokes owner sessions, and verifies that other data survives', async t => {
  const site = fixture(t);
  const { write, read, repoRoot, ownerDataRoot, agentDataDirectory } = site;
  const account = { id: 'shared-account', username: 'fixture' };
  write(ownerDataRoot, 'users.json', [account]);
  const executions = [
    { executionId: 'a', metadata: { tenantId: 'tenant-a', userId: 'a-user' } },
    { executionId: 'b', metadata: { tenantId: 'tenant-b', userId: 'b-user' } }
  ];
  write(agentDataDirectory, 'executions.json', executions);
  write(agentDataDirectory, 'approvals.json', {
    first: { executionId: 'a' }, second: { executionId: 'b' }
  });
  const result = await run({ ...site, ...authorize });
  assert.equal(result.verified, true);
  assert.deepEqual(read(agentDataDirectory, 'executions.json'), [executions[1]]);
  assert.deepEqual(read(agentDataDirectory, 'approvals.json'), { second: { executionId: 'b' } });
  assert.deepEqual(read(ownerDataRoot, 'owner.json').sessions, []);
  assert.deepEqual(read(ownerDataRoot, 'users.json'), [account]);
  assert.deepEqual(read(repoRoot, 'backup.json'), [{ note: 'retained backup fixture' }]);
});

test('tenant deletion rejects contradictory or unprovable legacy ownership before touching stores', async t => {
  const site = fixture(t);
  const { write, read, agentDataDirectory, ownerDataRoot } = site;
  const execution = { executionId: 'a', metadata: { tenantId: 'tenant-a' } };
  write(agentDataDirectory, 'executions.json', [execution]);
  for (const approval of [{ executionId: 'missing' }, { executionId: 'a', metadata: { tenantId: 'tenant-b' } }]) {
    write(agentDataDirectory, 'approvals.json', { first: approval });
    await assert.rejects(run({ ...site, ...authorize }), { code: 'DATA_DELETE_OWNERSHIP_UNPROVEN' });
    assert.deepEqual(read(agentDataDirectory, 'executions.json'), [execution]);
    assert.equal(read(ownerDataRoot, 'owner.json').sessions.length, 1);
  }
});

test('pending deletion blocks startup and resumes only the approved scope after partial progress', async t => {
  const site = fixture(t);
  const { write, read, repoRoot, agentDataDirectory, ownerDataRoot, config } = site;
  write(agentDataDirectory, 'executions.json', [{ executionId: 'a', metadata: { tenantId: 'tenant-a' } }]);
  await assert.rejects(run({ ...site, ...authorize, password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  await assert.rejects(run({ ...site, ...authorize, confirmation: 'DELETE:tenant-b' }), { code: 'DATA_DELETE_CONFIRMATION_REQUIRED' });
  await assert.rejects(run({
    ...site, ...authorize,
    afterWrite() { throw Object.assign(new Error('simulated interruption'), { code: 'TEST_INTERRUPTED' }); }
  }), { code: 'TEST_INTERRUPTED' });
  const { runStartupRecoveryGate } = require('../../../src/infrastructure/backup/startup-recovery-gate');
  assert.throws(() => runStartupRecoveryGate({ repoRoot, config, ownerDataRoot }), { code: 'DATA_DELETE_RESUME_REQUIRED' });
  await assert.rejects(run({ ...site, ...authorize, scope: { kind: 'all' }, confirmation: 'DELETE:ALL', resume: true }), {
    code: 'DATA_DELETE_PLAN_MISMATCH'
  });
  assert.equal((await run({ ...site, ...authorize, resume: true })).verified, true);
  assert.deepEqual(read(agentDataDirectory, 'executions.json'), []);
  assert.deepEqual(read(ownerDataRoot, 'owner.json').sessions, []);
  assert.doesNotThrow(() => runStartupRecoveryGate({ repoRoot, config, ownerDataRoot }));
});
