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
