'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BrowserRuntimeGateway = require('../../../../src/interfaces/http/browser-runtime-gateway');

const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'local-owner' });
const ORIGIN = 'https://orient.example';

function fixture() {
  let now = Date.parse('2026-12-18T12:00:00.000Z');
  const gateway = new BrowserRuntimeGateway({
    allowedOrigin: ORIGIN,
    apiVersion: 1,
    challengeTtlMs: 60_000,
    pairingTtlMs: 60_000,
    sessionTtlMs: 120_000,
    now: () => now
  });
  return { gateway, advance(ms) { now += ms; } };
}

test('pairing requires a one-time challenge and explicit Runtime-side approval', () => {
  const { gateway } = fixture();
  const challenge = gateway.createChallenge(principal);
  const pending = gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 });
  assert.equal(pending.status, 'pending');
  assert.equal(gateway.pollPairing({ requestId: pending.requestId, origin: ORIGIN, apiVersion: 1 }).status, 'pending');
  assert.equal(gateway.listPendingPairings(principal).length, 1);

  const approved = gateway.approvePairing(pending.requestId, principal);
  assert.equal(approved.status, 'approved');
  const completed = gateway.pollPairing({ requestId: pending.requestId, origin: ORIGIN, apiVersion: 1 });
  assert.equal(completed.status, 'paired');
  assert.equal(typeof completed.token, 'string');
  assert.ok(completed.token.length >= 40);
  assert.equal(gateway.authenticate(completed.token).origin, ORIGIN);
  assert.throws(
    () => gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 }),
    error => error.code === 'BROWSER_PAIRING_CODE_INVALID'
  );
});

test('unknown origin, invalid one-time code, and incompatible API version fail closed', () => {
  const { gateway } = fixture();
  const challenge = gateway.createChallenge(principal);
  assert.throws(
    () => gateway.requestPairing({ code: challenge.code, origin: 'https://evil.example', apiVersion: 1 }),
    error => error.code === 'BROWSER_ORIGIN_REJECTED'
  );
  assert.throws(
    () => gateway.requestPairing({ code: '00000000', origin: ORIGIN, apiVersion: 1 }),
    error => error.code === 'BROWSER_PAIRING_CODE_INVALID'
  );
  assert.throws(
    () => gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 999 }),
    error => error.code === 'BROWSER_VERSION_INCOMPATIBLE'
  );
});

test('expired pairing requests and sessions are rejected safely', () => {
  const { gateway, advance } = fixture();
  const challenge = gateway.createChallenge(principal);
  const pending = gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 });
  advance(60_001);
  assert.throws(
    () => gateway.approvePairing(pending.requestId, principal),
    error => error.code === 'BROWSER_PAIRING_EXPIRED'
  );

  const nextChallenge = gateway.createChallenge(principal);
  const nextPending = gateway.requestPairing({ code: nextChallenge.code, origin: ORIGIN, apiVersion: 1 });
  gateway.approvePairing(nextPending.requestId, principal);
  const paired = gateway.pollPairing({ requestId: nextPending.requestId, origin: ORIGIN, apiVersion: 1 });
  assert.equal(gateway.authenticate(paired.token).origin, ORIGIN);
  advance(120_001);
  assert.equal(gateway.authenticate(paired.token), null);
});

test('invalid tokens are rejected and active sessions can be revoked', () => {
  const { gateway } = fixture();
  assert.equal(gateway.authenticate('not-a-valid-token'), null);
  const challenge = gateway.createChallenge(principal);
  const pending = gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 });
  gateway.approvePairing(pending.requestId, principal);
  const paired = gateway.pollPairing({ requestId: pending.requestId, origin: ORIGIN, apiVersion: 1 });
  const session = gateway.authenticate(paired.token);
  assert.equal(gateway.revokeSession(session.sessionId, principal), true);
  assert.equal(gateway.authenticate(paired.token), null);
});

test('pairing and session diagnostics never expose credentials or user payloads', () => {
  const { gateway } = fixture();
  const challenge = gateway.createChallenge(principal);
  const pending = gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 });
  const serialized = JSON.stringify({
    challenge: { expiresAt: challenge.expiresAt },
    pending: gateway.listPendingPairings(principal),
    sessions: gateway.listSessions(principal)
  });
  assert.doesNotMatch(serialized, /token|password|prompt|memory|payload|secret/i);
  assert.doesNotMatch(JSON.stringify(pending), /token|password|prompt|memory|payload|secret/i);
});

test('gateway configuration rejects wildcard hostname origins', () => {
  assert.throws(() => new BrowserRuntimeGateway({ allowedOrigin: 'https://*.orient.example' }), /origin/i);
});

test('revoking an approved session prevents delivery of its pending credential', () => {
  const { gateway } = fixture();
  const { code } = gateway.createChallenge(principal);
  const { requestId } = gateway.requestPairing({ code, origin: ORIGIN, apiVersion: 1 });
  const { sessionId } = gateway.approvePairing(requestId, principal);
  assert.equal(gateway.revokeSession(sessionId, principal), true);
  assert.throws(() => gateway.pollPairing({ requestId, origin: ORIGIN, apiVersion: 1 }), {
    code: 'BROWSER_PAIRING_EXPIRED'
  });
});

test('production pairing uses a six-digit code valid for five minutes and a signed 24-hour session', () => {
  let now = 0;
  const gateway = new BrowserRuntimeGateway({ allowedOrigin: ORIGIN, now: () => now });
  const challenge = gateway.createChallenge(principal);
  assert.match(challenge.code, /^\d{6}$/);
  assert.equal(Date.parse(challenge.expiresAt), 300_000);
  now = 299_999;
  const { requestId } = gateway.requestPairing({ code: challenge.code, origin: ORIGIN, apiVersion: 1 });
  const approved = gateway.approvePairing(requestId, principal);
  assert.equal(Date.parse(approved.expiresAt) - now, 86_400_000);
  const { token } = gateway.pollPairing({ requestId, origin: ORIGIN, apiVersion: 1 });
  assert.match(token, /^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(gateway.authenticate(token).origin, ORIGIN);
  const [id, signature] = token.split('.');
  const changed = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  assert.equal(gateway.authenticate(id + '.' + changed), null);
  assert.equal(new BrowserRuntimeGateway({ allowedOrigin: ORIGIN }).authenticate(token), null);
  now += 86_400_000;
  assert.equal(gateway.authenticate(token), null);
});
