const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createPersistencePrincipal,
  resolvePersistenceRequestScope
} = require('../../../../src/core/security/persistence-principal');

test('resolves tenant and user scope only from the validated principal', () => {
  const principal = createPersistencePrincipal({
    tenantId: 'tenant-a',
    userId: 'user-a',
    role: 'user',
    sessionId: 'session-a'
  });

  assert.deepEqual(
    resolvePersistenceRequestScope({
      tenantId: 'tenant-a',
      persistencePrincipal: principal
    }),
    { tenantId: 'tenant-a', userId: 'user-a' }
  );
});


test('rejects missing and forged principals and fails on an explicit tenant mismatch', () => {
  const principal = createPersistencePrincipal({
    tenantId: 'tenant-a', userId: 'user-a', role: 'user', sessionId: 'session-a'
  });
  assert.throws(
    () => resolvePersistenceRequestScope({ tenantId: 'tenant-a' }),
    { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' }
  );
  assert.throws(
    () => resolvePersistenceRequestScope({ persistencePrincipal: { ...principal } }),
    { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' }
  );
  assert.throws(
    () => resolvePersistenceRequestScope({ tenantId: 'tenant-b', persistencePrincipal: principal }),
    { code: 'TENANT_PERSISTENCE_MISMATCH' }
  );
});
