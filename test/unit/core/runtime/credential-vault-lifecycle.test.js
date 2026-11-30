'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('node:util');
const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
const { createCredentialVault } = require('../../../../src/infrastructure/security/credential-vault-factory');

const TEST_SECRET = 'TEST-SECRET-NOT-REAL';

function createRuntime({ vault = createCredentialVault({ allowedProviderIds: ['openai'] }), scheduler, persistence, deferPersistenceStartup = false } = {}) {
  return {
    vault,
    runtime: new OrientRuntime({
      toolRegistry: { has: () => false, get: () => null },
      agentOrchestrator: { recover: async error => { throw error; } },
      credentialVault: vault,
      workflowScheduler: scheduler,
      persistence,
      deferPersistenceStartup
    })
  };
}

async function withFailingVaultBufferFill(vault, operation) {
  const originalFrom = Buffer.from;
  const originalFill = Buffer.prototype.fill;
  const captured = [];
  Buffer.from = function (...args) {
    const value = originalFrom.apply(Buffer, args);
    if (args[0] === TEST_SECRET) captured.push(value);
    return value;
  };
  try {
    vault.setSecret('openai', TEST_SECRET);
    Buffer.prototype.fill = function (...args) {
      if (captured.includes(this)) throw new Error('wipe failed');
      return originalFill.apply(this, args);
    };
    return await operation();
  } finally {
    Buffer.prototype.fill = originalFill;
    Buffer.from = originalFrom;
  }
}

test('runtime accepts a real factory vault and serialization does not expose its secret', async () => {
  const { runtime, vault } = createRuntime();
  vault.setSecret('openai', TEST_SECRET);
  const serialized = (() => {
    try { return JSON.stringify(runtime); } catch (error) { return error.message; }
  })();
  assert.equal(serialized.includes(TEST_SECRET), false);
  assert.equal(String(runtime).includes(TEST_SECRET), false);
  assert.equal(util.inspect(runtime).includes(TEST_SECRET), false);
  await runtime.shutdown({ cancelQueued: false });
});

test('runtime rejects a closed real vault at construction', () => {
  const vault = createCredentialVault({ allowedProviderIds: ['openai'] });
  vault.clear();
  assert.throws(() => new OrientRuntime({
    toolRegistry: { has: () => false, get: () => null },
    agentOrchestrator: { recover: async error => { throw error; } },
    credentialVault: vault
  }), TypeError);
});

test('runtime shuts infrastructure down before clearing the vault', async () => {
  const vault = createCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', TEST_SECRET);
  const scheduler = {
    async shutdown() {
      assert.equal(vault.closed, false);
      assert.equal(vault.getSecret('openai'), TEST_SECRET);
      return { stopped: true };
    }
  };
  const { runtime } = createRuntime({ vault, scheduler });
  await runtime.shutdown();
  assert.equal(vault.closed, true);
});

test('shutdown without startup still clears the real vault', async () => {
  const { runtime, vault } = createRuntime();
  vault.setSecret('openai', TEST_SECRET);
  await runtime.shutdown();
  assert.equal(vault.closed, true);
});

test('startup failure cleanup clears the real vault', async () => {
  const persistence = {
    tenantQuotas: {
      async ensureTenant() { throw new Error('quota startup failed'); }
    }
  };
  const { runtime, vault } = createRuntime({
    persistence,
    deferPersistenceStartup: true
  });
  vault.setSecret('openai', TEST_SECRET);
  await assert.rejects(runtime.start(), /quota startup failed/);
  await runtime.shutdown();
  assert.equal(vault.closed, true);
});

test('infrastructure shutdown failure remains the original error when vault cleanup succeeds', async () => {
  const original = Object.assign(new Error('scheduler shutdown failed'), { code: 'SCHEDULER_SHUTDOWN_FAILED' });
  const scheduler = { async shutdown() { throw original; } };
  const { runtime, vault } = createRuntime({ scheduler });
  vault.setSecret('openai', TEST_SECRET);
  await assert.rejects(runtime.shutdown(), error => error === original);
  assert.equal(vault.closed, true);
  assert.equal(runtime.lifecycleState, 'FAILED_TERMINAL');
});

test('clear failure becomes CREDENTIAL_VAULT_CLEAR_FAILED and runtime terminally fails', async () => {
  const { runtime, vault } = createRuntime();
  await withFailingVaultBufferFill(vault, async () => {
    await assert.rejects(runtime.shutdown(), error =>
      error.code === 'CREDENTIAL_VAULT_CLEAR_FAILED' && !error.message.includes(TEST_SECRET));
    assert.equal(vault.closed, true);
    assert.equal(runtime.lifecycleState, 'FAILED_TERMINAL');
    assert.throws(() => vault.getSecret('openai'), error => error.code === 'CREDENTIAL_VAULT_CLOSED');
  });
});

test('infrastructure and vault cleanup failures preserve infrastructure error and attach hidden cleanupError', async () => {
  const original = Object.assign(new Error('scheduler shutdown failed'), { code: 'SCHEDULER_SHUTDOWN_FAILED' });
  const scheduler = { async shutdown() { throw original; } };
  const { runtime, vault } = createRuntime({ scheduler });
  await withFailingVaultBufferFill(vault, async () => {
    await assert.rejects(runtime.shutdown(), error => {
      assert.equal(error, original);
      assert.equal(error.code, 'SCHEDULER_SHUTDOWN_FAILED');
      const descriptor = Object.getOwnPropertyDescriptor(error, 'cleanupError');
      assert.equal(descriptor.enumerable, false);
      assert.equal(descriptor.value.code, 'CREDENTIAL_VAULT_CLEAR_FAILED');
      assert.equal(error.message.includes(TEST_SECRET), false);
      return true;
    });
    assert.equal(runtime.lifecycleState, 'FAILED_TERMINAL');
  });
});

test('repeated shutdown clears a real vault once and preserves behavior without a vault', async () => {
  const vault = createCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', TEST_SECRET);
  let wipeCalls = 0;
  const originalFill = Buffer.prototype.fill;
  Buffer.prototype.fill = function (...args) {
    if (args[0] === 0) wipeCalls += 1;
    return originalFill.apply(this, args);
  };
  try {
    const { runtime } = createRuntime({ vault });
    await runtime.shutdown();
    await runtime.shutdown();
    assert.equal(vault.closed, true);
    assert.equal(wipeCalls, 1);
    assert.equal(runtime.lifecycleState, 'STOPPED');
  } finally {
    Buffer.prototype.fill = originalFill;
  }

  let shutdownCalls = 0;
  const scheduler = { async shutdown() { shutdownCalls += 1; return { stopped: true }; } };
  const runtimeWithoutVault = new OrientRuntime({
    toolRegistry: { has: () => false, get: () => null },
    agentOrchestrator: { recover: async error => { throw error; } },
    workflowScheduler: scheduler
  });
  await runtimeWithoutVault.shutdown();
  await runtimeWithoutVault.shutdown();
  assert.equal(shutdownCalls, 1);
  assert.equal(runtimeWithoutVault.lifecycleState, 'STOPPED');
});
