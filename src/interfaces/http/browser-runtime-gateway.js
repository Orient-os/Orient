'use strict';

const { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const { isExplicitBrowserOrigin } = require('./browser-runtime-origin-policy');

function gatewayError(code) {
  return Object.assign(new Error(code), { code });
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

class BrowserRuntimeGateway {
  constructor({
    allowedOrigins = [],
    apiVersion = 1,
    challengeTtlMs = 120_000,
    pairingTtlMs = 120_000,
    sessionTtlMs = 30 * 60_000,
    now = () => Date.now()
  } = {}) {
    if (!Array.isArray(allowedOrigins) || !allowedOrigins.every(isExplicitBrowserOrigin)) {
      throw new TypeError('Explicit HTTPS browser origins are required');
    }
    if (!Number.isSafeInteger(apiVersion) || apiVersion < 1) throw new TypeError('A positive API version is required');
    for (const value of [challengeTtlMs, pairingTtlMs, sessionTtlMs]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Gateway TTL values must be positive integers');
    }
    if (typeof now !== 'function') throw new TypeError('A clock function is required');
    this.allowedOrigins = new Set(allowedOrigins);
    this.apiVersion = apiVersion;
    this.challengeTtlMs = challengeTtlMs;
    this.pairingTtlMs = pairingTtlMs;
    this.sessionTtlMs = sessionTtlMs;
    this.now = now;
    this.challenge = null;
    this.pairings = new Map();
    this.sessions = new Map();
  }

  assertVersion(version) {
    if (version !== this.apiVersion) throw gatewayError('BROWSER_VERSION_INCOMPATIBLE');
  }

  assertOrigin(origin) {
    if (typeof origin !== 'string' || !this.allowedOrigins.has(origin)) {
      throw gatewayError('BROWSER_ORIGIN_REJECTED');
    }
  }

  createChallenge() {
    const now = this.now();
    const code = String(randomInt(10_000_000, 100_000_000));
    this.challenge = {
      hash: digest(code),
      expiresAt: now + this.challengeTtlMs,
      attempts: 0
    };
    return { code, expiresAt: new Date(this.challenge.expiresAt).toISOString() };
  }

  requestPairing({ code, origin, apiVersion } = {}) {
    this.assertOrigin(origin);
    this.assertVersion(apiVersion);
    const challenge = this.challenge;
    if (!challenge || challenge.expiresAt <= this.now() || challenge.attempts >= 5) {
      this.challenge = null;
      throw gatewayError('BROWSER_PAIRING_CODE_INVALID');
    }
    const candidate = typeof code === 'string' && /^\d{8}$/.test(code) ? digest(code) : digest('');
    if (!timingSafeEqual(challenge.hash, candidate)) {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) this.challenge = null;
      throw gatewayError('BROWSER_PAIRING_CODE_INVALID');
    }
    this.challenge = null;
    const requestId = randomUUID();
    const now = this.now();
    this.pairings.set(requestId, {
      requestId,
      origin,
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.pairingTtlMs,
      token: null,
      sessionId: null
    });
    return { requestId, status: 'pending', expiresAt: new Date(now + this.pairingTtlMs).toISOString() };
  }

  listPendingPairings() {
    const now = this.now();
    for (const [id, pairing] of this.pairings) {
      if (pairing.expiresAt <= now) this.pairings.delete(id);
    }
    return [...this.pairings.values()]
      .filter(pairing => pairing.status === 'pending')
      .map(({ requestId, origin, createdAt, expiresAt }) => ({
        requestId,
        origin,
        createdAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString()
      }));
  }

  getPendingPairing(requestId) {
    const pairing = this.pairings.get(requestId);
    if (!pairing || pairing.expiresAt <= this.now()) {
      this.pairings.delete(requestId);
      throw gatewayError('BROWSER_PAIRING_EXPIRED');
    }
    if (pairing.status !== 'pending') throw gatewayError('BROWSER_PAIRING_NOT_PENDING');
    return pairing;
  }

  approvePairing(requestId) {
    const pairing = this.getPendingPairing(requestId);
    const token = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const expiresAt = this.now() + this.sessionTtlMs;
    this.sessions.set(sessionId, {
      sessionId,
      tokenHash: digest(token),
      origin: pairing.origin,
      createdAt: this.now(),
      expiresAt
    });
    pairing.status = 'approved';
    pairing.sessionId = sessionId;
    pairing.token = token;
    pairing.expiresAt = expiresAt;
    return { status: 'approved', sessionId, origin: pairing.origin, expiresAt: new Date(expiresAt).toISOString() };
  }

  declinePairing(requestId) {
    const pairing = this.getPendingPairing(requestId);
    pairing.status = 'declined';
    return { status: 'declined' };
  }

  pollPairing({ requestId, origin, apiVersion } = {}) {
    this.assertOrigin(origin);
    this.assertVersion(apiVersion);
    const pairing = this.pairings.get(requestId);
    if (!pairing || pairing.origin !== origin || pairing.expiresAt <= this.now()) {
      this.pairings.delete(requestId);
      throw gatewayError('BROWSER_PAIRING_EXPIRED');
    }
    if (pairing.status === 'pending') return { status: 'pending' };
    if (pairing.status === 'declined') throw gatewayError('BROWSER_PAIRING_DECLINED');
    if (pairing.status !== 'approved' || typeof pairing.token !== 'string') {
      throw gatewayError('BROWSER_PAIRING_NOT_PENDING');
    }
    const token = pairing.token;
    pairing.token = null;
    pairing.status = 'delivered';
    this.pairings.delete(requestId);
    return { status: 'paired', token };
  }

  authenticate(token) {
    if (typeof token !== 'string' || token.length < 40 || token.length > 128) return null;
    const candidate = digest(token);
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
        continue;
      }
      if (timingSafeEqual(session.tokenHash, candidate)) {
        return {
          sessionId: session.sessionId,
          origin: session.origin,
          expiresAt: new Date(session.expiresAt).toISOString()
        };
      }
    }
    return null;
  }

  listSessions() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    return [...this.sessions.values()].map(({ sessionId, origin, createdAt, expiresAt }) => ({
      sessionId,
      origin,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString()
    }));
  }

  revokeSession(sessionId) {
    if (!this.sessions.delete(sessionId)) return false;
    for (const [requestId, pairing] of this.pairings) {
      if (pairing.sessionId === sessionId) this.pairings.delete(requestId);
    }
    return true;
  }
}

module.exports = BrowserRuntimeGateway;
