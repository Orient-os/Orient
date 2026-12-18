'use strict';

const OwnerAuthService = require('../../src/core/security/owner-auth-service');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');

function testExecutionOptions(runtime, options = {}) {
  return {
    persistencePrincipal: createPersistencePrincipal({
      tenantId: runtime.tenantId ?? 'local',
      userId: runtime.userId ?? 'local',
      role: 'owner',
      sessionId: options.ownerSessionContext?.sessionId ?? 'test-execution-session'
    }),
    ...options
  };
}

async function testOwnerSession() {
  const password = 'temporary-runtime-owner-fixture';
  const ownerAuth = new OwnerAuthService({ password });
  const login = await ownerAuth.login({ password });
  return { ownerAuth, cookie: 'orient_owner_session=' + login.token, csrfToken: login.csrfToken };
}

module.exports = { testExecutionOptions, testOwnerSession };
