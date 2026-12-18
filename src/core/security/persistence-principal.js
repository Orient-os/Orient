'use strict';

const AppError = require('../errors/AppError');

const issuedPrincipals = new WeakSet();

function validateIdentifier(value, field) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 ||
      value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) {
    throw Object.assign(new TypeError(`${field} must be a non-empty identifier of at most 200 characters`), {
      code: 'PERSISTENCE_PRINCIPAL_INVALID'
    });
  }
  return value;
}

/**
 * Immutable identity envelope for one authenticated persistence operation.
 * Construct this only after the HTTP/runtime boundary has resolved the
 * authenticated owner or user session; never populate it from client-supplied
 * identity fields.
 */
/**
 * The legacy ownerId-only form (without role) is reserved for internal
 * compatibility callers. HTTP/runtime boundaries must pass explicit userId
 * and role values derived from an authenticated server-side session.
 */
function createPersistencePrincipal({ tenantId, userId, ownerId, role, sessionId } = {}) {
  // Existing internal owner-scoped callers may still provide ownerId. Treat
  // that legacy form as an owner principal while requiring explicit role for
  // every canonical userId-based call.
  const resolvedUserId = userId === undefined ? ownerId : userId;
  const resolvedRole = role === undefined && userId === undefined && ownerId !== undefined
    ? 'owner'
    : role;
  if (resolvedRole !== 'owner' && resolvedRole !== 'user') {
    throw Object.assign(new TypeError("role must be 'owner' or 'user'"), {
      code: 'PERSISTENCE_PRINCIPAL_INVALID'
    });
  }
  const principal = {
    tenantId: validateIdentifier(tenantId, 'tenantId'),
    userId: validateIdentifier(resolvedUserId, 'userId'),
    role: resolvedRole,
    sessionId: validateIdentifier(sessionId, 'sessionId')
  };
  // PostgreSQL owner-scoped repositories still use the legacy scope name.
  // Keep it as a read-only, non-enumerable alias without expanding the
  // public principal contract or changing any persistence schema.
  Object.defineProperty(principal, 'ownerId', {
    value: principal.userId,
    enumerable: false,
    writable: false,
    configurable: false
  });
  Object.freeze(principal);
  issuedPrincipals.add(principal);
  return principal;
}

function assertPersistencePrincipal(principal) {
  if (!principal || typeof principal !== 'object' || !issuedPrincipals.has(principal)) {
    throw Object.assign(new TypeError('A validated persistence principal is required'), {
      code: 'PERSISTENCE_PRINCIPAL_REQUIRED'
    });
  }
  return principal;
}

function resolvePersistenceRequestScope({ tenantId = null, persistencePrincipal = null } = {}) {
  let principal;
  try {
    principal = assertPersistencePrincipal(persistencePrincipal);
  } catch {
    throw new AppError('A validated persistence principal is required', 401, 'PERSISTENCE_PRINCIPAL_REQUIRED');
  }
  if (tenantId !== null && tenantId !== principal.tenantId) {
    throw new AppError('Persistence principal tenant mismatch', 403, 'TENANT_PERSISTENCE_MISMATCH');
  }
  return { tenantId: principal.tenantId, userId: principal.userId };
}

module.exports = {
  createPersistencePrincipal,
  assertPersistencePrincipal,
  resolvePersistenceRequestScope
};
