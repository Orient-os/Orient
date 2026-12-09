'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Repository = require('../../../../../src/infrastructure/persistence/json/provider-consent.repository');

const record = overrides => ({
  providerId: 'provider-a', endpoint: 'https://models.example.test',
  grantedAt: '2026-11-30T10:00:00.000Z', revokedAt: null, ...overrides
});
function temp() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-consent-'));
  return { directory, file: path.join(directory, 'consent.json') };
}

test('missing file means no consent; atomic write survives repository reload', () => {
  const { directory, file } = temp();
  try {
    const repo = new Repository(file);
    assert.deepEqual(repo.read(), []);
    repo.write([record()]);
    assert.deepEqual(new Repository(file).read(), [record()]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('non-string, invalid ISO, missing and extra record fields are rejected', () => {
  const { directory, file } = temp();
  try {
    const repo = new Repository(file);
    for (const item of [
      record({ grantedAt: 123 }), record({ grantedAt: '2026-02-30T10:00:00Z' }),
      record({ revokedAt: 123 }), record({ revokedAt: 'bad' }),
      record({ extra: true }), { providerId: 'provider-a', endpoint: 'https://models.example.test', grantedAt: '2026-11-30T10:00:00Z' }
    ]) assert.throws(() => repo.write([item]), error => error.code === 'MODEL_PROVIDER_CONSENT_STORAGE_INVALID');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('invalid JSON, non-array roots and duplicate provider IDs fail closed', () => {
  const { directory, file } = temp();
  try {
    const repo = new Repository(file);
    for (const raw of ['{', 'null', '{}', '[]\n[', JSON.stringify([record(), record()])]) {
      fs.writeFileSync(file, raw);
      assert.throws(() => repo.read(), error => error.code === 'MODEL_PROVIDER_CONSENT_STORAGE_INVALID');
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('unreadable file and write failure fail closed', () => {
  const { directory, file } = temp();
  try {
    fs.mkdirSync(file);
    const repo = new Repository(file);
    assert.throws(() => repo.read(), error => error.code === 'MODEL_PROVIDER_CONSENT_READ_FAILED');
    assert.throws(() => repo.write([record()]), error => error.code === 'MODEL_PROVIDER_CONSENT_WRITE_FAILED');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('file mode is private where POSIX permissions are supported', () => {
  const { directory, file } = temp();
  try {
    new Repository(file).write([record()]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
