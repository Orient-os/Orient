'use strict';

const { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const { assertPersistencePrincipal, createPersistencePrincipal } = require('../../core/security/persistence-principal');
const { parseBrowserRuntimeOrigin } = require('./browser-runtime-origin-policy');

function gatewayError(code) {
  return Object.assign(new Error(code), { code });
}

function challengeKey(code) {
  return createHash('sha256').update(code).digest('hex');
}

function identityKey(principal) {
  const { tenantId, role, userId } = assertPersistencePrincipal(principal);
  return JSON.stringify([tenantId, role, userId]);
}

class BrowserRuntimeGateway {
  #signingKey = randomBytes(32);

  #sign(sessionId) {
    return createHmac('sha256', this.#signingKey).update(sessionId).digest();
  }

  constructor({
    allowedOrigin,
    apiVersion = 1,
    challengeTtlMs = 300_000,
    pairingTtlMs = 120_000,
    sessionTtlMs = 24 * 60 * 60_000,
    now = () => Date.now()
  } = {}) {
    this.allowedOrigin = parseBrowserRuntimeOrigin(allowedOrigin);
    if (!this.allowedOrigin) throw new TypeError('An explicit HTTPS browser origin is required');
    if (!Number.isSafeInteger(apiVersion) || apiVersion < 1) throw new TypeError('A positive API version is required');
    for (const value of [challengeTtlMs, pairingTtlMs, sessionTtlMs]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Gateway TTL values must be positive integers');
    }
    if (typeof now !== 'function') throw new TypeError('A clock function is required');
    this.apiVersion = apiVersion;
    this.challengeTtlMs = challengeTtlMs;
    this.pairingTtlMs = pairingTtlMs;
    this.sessionTtlMs = sessionTtlMs;
    this.now = now;
    this.challenges = new Map();
    this.failedCodes = [];
    this.pairings = new Map();
    this.sessions = new Map();
  }

  assertVersion(version) {
    if (version !== this.apiVersion) throw gatewayError('BROWSER_VERSION_INCOMPATIBLE');
  }

  assertOrigin(origin) {
    if (typeof origin !== 'string' || origin !== this.allowedOrigin) {
      throw gatewayError('BROWSER_ORIGIN_REJECTED');
    }
  }

  createChallenge(principal) {
    const identity = identityKey(principal);
    const now = this.now();
    for (const [key, challenge] of this.challenges) {
      if (challenge.expiresAt <= now || challenge.identity === identity) this.challenges.delete(key);
    }
    if (this.challenges.size >= 16) throw gatewayError('BROWSER_PAIRING_CAPACITY');
    let code;
    let key;
    do {
      code = String(randomInt(1_000_000)).padStart(6, '0');
      key = challengeKey(code);
    } while (this.challenges.has(key));
    const expiresAt = now + this.challengeTtlMs;
    this.challenges.set(key, { origin: this.allowedOrigin, identity, principal, expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  requestPairing({ code, origin, apiVersion } = {}) {
    this.assertOrigin(origin);
    this.assertVersion(apiVersion);
    const now = this.now();
    this.failedCodes = this.failedCodes.filter(at => at > now - 60_000);
    if (this.failedCodes.length >= 5) throw gatewayError('BROWSER_PAIRING_RATE_LIMITED');
    const key = typeof code === 'string' && /^\d{6}$/.test(code) ? challengeKey(code) : null;
    const challenge = this.challenges.get(key);
    if (!challenge || challenge.origin !== origin || challenge.expiresAt <= now) {
      this.failedCodes.push(now);
      if (challenge?.expiresAt <= now) this.challenges.delete(key);
      throw gatewayError('BROWSER_PAIRING_CODE_INVALID');
    }
    this.challenges.delete(key);
    const requestId = randomUUID();
    this.pairings.set(requestId, {
      requestId,
      origin,
      identity: challenge.identity,
      principal: challenge.principal,
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.pairingTtlMs,
      sessionId: null
    });
    return { requestId, status: 'pending', expiresAt: new Date(now + this.pairingTtlMs).toISOString() };
  }

  listPendingPairings(principal) {
    const identity = identityKey(principal);
    const now = this.now();
    for (const [id, pairing] of this.pairings) {
      if (pairing.expiresAt <= now) this.#discardPairing(id, pairing);
    }
    return [...this.pairings.values()]
      .filter(pairing => pairing.status === 'pending' && pairing.identity === identity)
      .map(({ requestId, origin, createdAt, expiresAt }) => ({
        requestId,
        origin,
        createdAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString()
      }));
  }

  #discardPairing(id, pairing) {
    if (pairing?.sessionId) this.sessions.delete(pairing.sessionId);
    this.pairings.delete(id);
  }

  #getPendingPairing(requestId, principal) {
    const identity = identityKey(principal);
    const pairing = this.pairings.get(requestId);
    if (!pairing || pairing.expiresAt <= this.now()) {
      this.#discardPairing(requestId, pairing);
      throw gatewayError('BROWSER_PAIRING_EXPIRED');
    }
    if (pairing.identity !== identity) throw gatewayError('BROWSER_PAIRING_EXPIRED');
    if (pairing.status !== 'pending') throw gatewayError('BROWSER_PAIRING_NOT_PENDING');
    return pairing;
  }

  approvePairing(requestId, principal) {
    const pairing = this.#getPendingPairing(requestId, principal);
    const sessionId = randomUUID();
    const expiresAt = this.now() + this.sessionTtlMs;
    this.sessions.set(sessionId, {
      sessionId,
      origin: pairing.origin,
      identity: pairing.identity,
      principal: createPersistencePrincipal({ ...pairing.principal, sessionId }),
      createdAt: this.now(),
      expiresAt
    });
    pairing.status = 'approved';
    pairing.sessionId = sessionId;
    return { status: 'approved', sessionId, origin: pairing.origin, expiresAt: new Date(expiresAt).toISOString() };
  }

  declinePairing(requestId, principal) {
    const pairing = this.#getPendingPairing(requestId, principal);
    pairing.status = 'declined';
    return { status: 'declined' };
  }

  pollPairing({ requestId, origin, apiVersion } = {}) {
    this.assertOrigin(origin);
    this.assertVersion(apiVersion);
    const pairing = this.pairings.get(requestId);
    if (!pairing || pairing.origin !== origin || pairing.expiresAt <= this.now()) {
      this.#discardPairing(requestId, pairing);
      throw gatewayError('BROWSER_PAIRING_EXPIRED');
    }
    if (pairing.status === 'pending') return { status: 'pending' };
    if (pairing.status === 'declined') throw gatewayError('BROWSER_PAIRING_DECLINED');
    if (pairing.status !== 'approved' || !this.sessions.has(pairing.sessionId)) {
      throw gatewayError('BROWSER_PAIRING_NOT_PENDING');
    }
    const token = pairing.sessionId + '.' + this.#sign(pairing.sessionId).toString('base64url');
    this.pairings.delete(requestId);
    return { status: 'paired', token };
  }

  authenticate(token) {
    if (typeof token !== 'string') return null;
    const match = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match || match[0] !== token) return null;
    const [, sessionId, signature] = match;
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(sessionId);
      return null;
    }
    const expected = this.#sign(sessionId).toString('base64url');
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    return {
      sessionId,
      origin: session.origin,
      principal: session.principal,
      expiresAt: new Date(session.expiresAt).toISOString()
    };
  }

  listSessions(principal) {
    const actor = assertPersistencePrincipal(principal);
    const identity = identityKey(actor);
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.#removeSession(id);
    }
    return [...this.sessions.values()]
      .filter(session => session.identity === identity ||
        (actor.role === 'owner' && actor.tenantId === session.principal.tenantId))
      .map(({ sessionId, origin, principal: subject, createdAt, expiresAt }) => ({
        sessionId,
        origin,
        role: subject.role,
        createdAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString()
      }));
  }

  #removeSession(sessionId) {
    this.sessions.delete(sessionId);
    for (const [requestId, pairing] of this.pairings) {
      if (pairing.sessionId === sessionId) this.pairings.delete(requestId);
    }
  }

  revokeSession(sessionId, principal) {
    const actor = assertPersistencePrincipal(principal);
    const session = this.sessions.get(sessionId);
    if (!session || session.principal.tenantId !== actor.tenantId ||
        (actor.role !== 'owner' && session.identity !== identityKey(actor))) return false;
    this.#removeSession(sessionId);
    return true;
  }

  revokeAccount(tenantId, role, userId) {
    const belongsToAccount = ({ principal }) => principal.role === role &&
      principal.tenantId === tenantId && principal.userId === userId;
    let revoked = 0;
    for (const [key, challenge] of this.challenges) {
      if (belongsToAccount(challenge)) this.challenges.delete(key);
    }
    for (const [id, pairing] of this.pairings) {
      if (!belongsToAccount(pairing)) continue;
      if (this.sessions.has(pairing.sessionId)) revoked++;
      this.#discardPairing(id, pairing);
    }
    for (const [id, session] of this.sessions) {
      if (!belongsToAccount(session)) continue;
      this.#removeSession(id);
      revoked++;
    }
    return revoked;
  }
}

module.exports = BrowserRuntimeGateway;
