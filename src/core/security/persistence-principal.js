'use strict';

const AppError = require('../errors/AppError');
const logger = require('../logging/logger');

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

function assertUserPersistencePrincipal(persistencePrincipal) {
  const principal = assertPersistencePrincipal(persistencePrincipal);
  if (typeof principal.userId !== 'string' || !principal.userId) {
    throw Object.assign(new TypeError('A user persistence principal is required'), {
      code: 'PERSISTENCE_USER_PRINCIPAL_REQUIRED'
    });
  }
  return principal;
}

function assertPrincipalTenant(persistencePrincipal, tenantId) {
  const principal = assertPersistencePrincipal(persistencePrincipal);
  if (tenantId !== null && tenantId !== undefined && tenantId !== principal.tenantId) {
    throw Object.assign(new Error('Persistence principal tenant mismatch'), {
      code: 'TENANT_PERSISTENCE_MISMATCH'
    });
  }
  return principal;
}

function resolveRecordUserId(record, paths = [['userId'], ['metadata', 'userId']]) {
  const values = paths
    .map(path => path.reduce((value, key) => value?.[key], record))
    .filter(value => value !== undefined && value !== null && value !== '');
  const unique = [...new Set(values)];
  if (unique.length > 1) {
    throw Object.assign(new Error('Record contains conflicting user identities'), {
      code: 'PERSISTENCE_IDENTITY_CONFLICT'
    });
  }
  return unique[0] || null;
}

function assertRecordBelongsToPrincipal(record, persistencePrincipal, options = {}) {
  const principal = assertUserPersistencePrincipal(persistencePrincipal);
  let userId;
  try {
    userId = resolveRecordUserId(record, options.paths);
  } catch (error) {
    if (error.code === 'PERSISTENCE_IDENTITY_CONFLICT' && options.skipConflictingIdentity && !options.forWrite) {
      const recordType = options.recordType;
      const id = recordType === 'execution' ? record.executionId ?? record.id : record.id;
      const recordId = typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ? id : null;
      const diagnostic = { recordType, recordId, code: error.code };
      logger.warn('Excluded record with conflicting persistence identity', diagnostic);
      options.onIdentityConflict?.(diagnostic);
      return false;
    }
    throw error;
  }
  if (!userId) {
    if (options.allowUnowned === true) return null;
    if (options.forWrite === true) {
      throw Object.assign(new Error('Unowned records cannot be written through a user scope'), {
        code: 'PERSISTENCE_USER_MISMATCH'
      });
    }
    return false;
  }
  if (userId !== principal.userId) {
    if (options.forWrite === true) {
      throw Object.assign(new Error('Record user identity does not match persistence principal'), {
        code: 'PERSISTENCE_USER_MISMATCH'
      });
    }
    return false;
  }
  return userId;
}

module.exports = {
  createPersistencePrincipal,
  assertPersistencePrincipal,
  resolvePersistenceRequestScope,
  assertUserPersistencePrincipal,
  assertPrincipalTenant,
  resolveRecordUserId,
  assertRecordBelongsToPrincipal
};
