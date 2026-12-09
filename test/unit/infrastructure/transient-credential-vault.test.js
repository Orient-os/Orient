'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const TransientCredentialVault = require('../../../src/infrastructure/security/transient-credential-vault');

const TEST_SECRET = 'TEST-SECRET-NOT-REAL';
const createVault = (allowedProviderIds = ['openai', 'ollama']) =>
  new TransientCredentialVault({ allowedProviderIds });

function withCapturedSecretBuffers(operation) {
  const originalFrom = Buffer.from;
  const captured = [];
  Buffer.from = function (...args) {
    const value = originalFrom.apply(Buffer, args);
    if (args[0] === TEST_SECRET || typeof args[0] === 'string' && args[0].startsWith(TEST_SECRET)) {
      captured.push(value);
    }
    return value;
  };
  try {
    return operation(captured);
  } finally {
    Buffer.from = originalFrom;
  }
}

test('set/get return the secret and overwrite wipes the previous Buffer', () => {
  withCapturedSecretBuffers(captured => {
    const vault = createVault();
    vault.setSecret('openai', TEST_SECRET);
    assert.equal(vault.getSecret('openai'), TEST_SECRET);
    vault.setSecret('openai', TEST_SECRET);
    assert.equal(captured.length, 2);
    assert.deepEqual([...captured[0]], new Array(captured[0].length).fill(0));
    assert.equal(vault.deleteSecret('openai'), true);
    assert.equal(vault.hasSecret('openai'), false);
    assert.deepEqual([...captured[1]], new Array(captured[1].length).fill(0));
    vault.clear();
  });
});

test('malformed provider identifiers use CREDENTIAL_PROVIDER_INVALID', () => {
  const vault = createVault();
  for (const providerId of ['', null, 1, {}, 'bad/provider', 'bad\n', 'x'.repeat(65)]) {
    assert.throws(
      () => vault.hasSecret(providerId),
      error => error.code === 'CREDENTIAL_PROVIDER_INVALID'
    );
  }
  vault.clear();
});

test('valid provider identifiers outside the allowlist are unknown, including prototype names', () => {
  const vault = createVault([]);
  for (const providerId of ['openai', '__proto__', 'constructor']) {
    assert.throws(
      () => vault.setSecret(providerId, TEST_SECRET),
      error => error.code === 'CREDENTIAL_PROVIDER_UNKNOWN'
    );
  }
  vault.clear();

  const prototypeIds = createVault(['__proto__', 'constructor']);
  for (const providerId of ['__proto__', 'constructor']) {
    prototypeIds.setSecret(providerId, TEST_SECRET);
    assert.equal(prototypeIds.getSecret(providerId), TEST_SECRET);
    assert.equal(prototypeIds.hasSecret(providerId), true);
    assert.equal(prototypeIds.deleteSecret(providerId), true);
  }
  prototypeIds.clear();
});

test('secret validation rejects non-strings, empty values, whitespace and control characters without disclosure', () => {
  const vault = createVault();
  const invalidValues = [null, 1, Buffer.from(TEST_SECRET), {}, '', `${TEST_SECRET} `, `${TEST_SECRET}\n`, `${TEST_SECRET}\r`, `${TEST_SECRET}\0`];
  for (const value of invalidValues) {
    assert.throws(() => vault.setSecret('openai', value), error => {
      assert.equal(error.code, 'CREDENTIAL_SECRET_INVALID');
      assert.equal(error.message.includes(TEST_SECRET), false);
      assert.equal(error.stack.includes(TEST_SECRET), false);
      return true;
    });
  }

  const accepted = TEST_SECRET.repeat(Math.ceil(4096 / TEST_SECRET.length)).slice(0, 4096);
  vault.setSecret('openai', accepted);
  assert.equal(vault.getSecret('openai').length, 4096);
  const rejected = TEST_SECRET.repeat(Math.ceil(4097 / TEST_SECRET.length)).slice(0, 4097);
  assert.throws(() => vault.setSecret('openai', rejected), error =>
    error.code === 'CREDENTIAL_SECRET_INVALID' && !error.message.includes(TEST_SECRET));
  vault.clear();
});

test('clear zeroizes captured buffers, closes all four access methods and is idempotent', () => {
  withCapturedSecretBuffers(captured => {
    const vault = createVault();
    vault.setSecret('openai', TEST_SECRET);
    vault.clear();
    assert.equal(vault.closed, true);
    assert.deepEqual([...captured[0]], new Array(captured[0].length).fill(0));
    for (const operation of [
      () => vault.getSecret('openai'),
      () => vault.hasSecret('openai'),
      () => vault.setSecret('openai', TEST_SECRET),
      () => vault.deleteSecret('openai')
    ]) {
      assert.throws(operation, error => error.code === 'CREDENTIAL_VAULT_CLOSED');
    }
    assert.doesNotThrow(() => vault.clear());
    assert.doesNotThrow(() => vault.clear());
  });
});

test('vault performs no filesystem writes and exposes no secret through serialization or errors', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-credential-vault-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const before = fs.readdirSync(directory);
  const methods = ['writeFile', 'writeFileSync', 'appendFile', 'createWriteStream', 'rename', 'mkdir'];
  const originals = new Map();
  const calls = [];
  const consoleCalls = [];
  const consoleMethods = ['log', 'warn', 'error'];
  const originalConsole = new Map();
  for (const method of consoleMethods) {
    originalConsole.set(method, console[method]);
    console[method] = (...args) => consoleCalls.push([method, ...args]);
  }
  for (const method of methods) {
    originals.set(method, fs[method]);
    fs[method] = function (...args) {
      calls.push(method);
      return originals.get(method).apply(this, args);
    };
  }
  try {
    const vault = createVault();
    vault.setSecret('openai', TEST_SECRET);
    assert.equal(vault.getSecret('openai'), TEST_SECRET);
    assert.equal(Object.isExtensible(vault), false);
    assert.equal(typeof vault.on, 'undefined');
    assert.deepEqual(fs.readdirSync(directory), before);
    assert.deepEqual(calls, []);
    assert.deepEqual(consoleCalls, []);
    const representations = [JSON.stringify(vault), String(vault), util.inspect(vault)];
    for (const value of representations) assert.equal(value.includes(TEST_SECRET), false);
    assert.throws(() => vault.getSecret('ollama'), error =>
      error.code === 'CREDENTIAL_NOT_FOUND' && !error.message.includes(TEST_SECRET) &&
      !error.stack.includes(TEST_SECRET));
    assert.equal(vault.hasSecret('ollama'), false);
    assert.equal(vault.deleteSecret('ollama'), false);
    vault.clear();
  } finally {
    for (const method of methods) fs[method] = originals.get(method);
    for (const method of consoleMethods) console[method] = originalConsole.get(method);
  }
});

