'use strict';

const { assertPersistencePrincipal } = require('../../core/security/persistence-principal');

function resolvePersistenceRequestScope({ tenantId = null, persistencePrincipal = null } = {}) {
  if (!persistencePrincipal) {
    return { tenantId: tenantId || null, ownerId: null };
  }

  const principal = assertPersistencePrincipal(persistencePrincipal);
  const effectiveTenant = tenantId ? (tenantId || 'local') : (principal.tenantId || null);
  if (effectiveTenant && principal.tenantId !== effectiveTenant) {
    const error = new Error('Persistence principal tenant mismatch');
    error.code = 'TENANT_PERSISTENCE_MISMATCH';
    throw error;
  }

  return {
    tenantId: effectiveTenant,
    ownerId: principal.ownerId
  };
}

module.exports = { resolvePersistenceRequestScope };
