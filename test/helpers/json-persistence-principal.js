const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');

function jsonPrincipal(userId = 'user-a', tenantId = 'tenant-a') {
  return createPersistencePrincipal({
    tenantId,
    userId,
    role: 'user',
    sessionId: `session-${userId}`
  });
}

module.exports = { jsonPrincipal };
