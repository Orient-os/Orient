'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Policy = require('../../../../src/core/model/provider-consent-policy');

function repository(initial = []) {
  let data = initial.map(item => ({ ...item }));
  return { read: () => data.map(item => ({ ...item })), write: value => { data = value.map(item => ({ ...item })); } };
}
const remote = (id, endpoint = 'https://models.example.test/v1') => ({ id, endpoint, locality: 'remote' });

test('consent binds provider ID and normalized origin', () => {
  const repo = repository();
  const policy = new Policy({ repository: repo, now: () => '2026-11-30T10:00:00Z' });
  policy.grant(remote('A'));
  assert.equal(policy.authorize(remote('A')), true);
  assert.equal(policy.authorize(remote('B')), false);
  assert.equal(policy.authorize(remote('A', 'https://models.example.test:444/v1')), false);
  assert.deepEqual(Object.keys(repo.read()[0]).sort(), ['endpoint', 'grantedAt', 'providerId', 'revokedAt']);
});

test('scheme, host and port changes each require a new grant', () => {
  const policy = new Policy({ repository: repository(), now: () => '2026-11-30T10:00:00Z' });
  policy.grant(remote('A'));
  for (const endpoint of ['http://models.example.test', 'https://other.example.test', 'https://models.example.test:444']) {
    assert.equal(policy.authorize(remote('A', endpoint)), false);
  }
});

test('revocation blocks new calls and a later grant has a fresh timestamp', () => {
  const repo = repository();
  let now = '2026-11-30T10:00:00Z';
  const policy = new Policy({ repository: repo, now: () => now });
  policy.grant(remote('A'));
  now = '2026-11-30T11:00:00Z';
  assert.equal(policy.revoke(remote('A')), true);
  assert.equal(policy.authorize(remote('A')), false);
  now = '2026-11-30T12:00:00Z';
  policy.grant(remote('A'));
  assert.equal(policy.authorize(remote('A')), true);
  assert.equal(repo.read()[0].grantedAt, now);
});

test('missing, unreadable or failing consent storage denies access', () => {
  assert.equal(new Policy({ repository: repository() }).authorize(remote('A')), false);
  const policy = new Policy({ repository: { read() { throw Error('secret path and request'); }, write() {} } });
  assert.equal(policy.authorize(remote('A')), false);
});

test('invalid endpoint and non-local credentials are rejected; local passes', () => {
  const policy = new Policy({ repository: repository() });
  assert.equal(policy.authorize(remote('A', 'file:///tmp/model')), false);
  assert.equal(policy.authorize(remote('A', 'https://user:pass@models.example.test')), false);
  assert.equal(policy.authorize({ id: 'ollama', locality: 'local' }), true);
});

test('grant rejects non-string or invalid ISO timestamps', () => {
  const policy = new Policy({ repository: repository(), now: () => 123 });
  assert.throws(() => policy.grant(remote('A')), error => error.code === 'MODEL_PROVIDER_CONSENT_INVALID');
  assert.equal(Policy.isIsoTimestamp('2026-02-30T10:00:00Z'), false);
  assert.equal(Policy.isIsoTimestamp(1764496800000), false);
});
