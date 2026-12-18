const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The event adapter's production filesystem hardening is POSIX-only. The
// identity behavior under test does not depend on the platform flag.
if (typeof fs.constants.O_NOFOLLOW !== 'number') {
  Object.defineProperty(fs.constants, 'O_NOFOLLOW', { value: 0 });
}

const ExecutionRepository = require('../../../../src/infrastructure/persistence/json/execution.repository');
const EventRepository = require('../../../../src/infrastructure/persistence/json/event.repository');
const ApprovalRepository = require('../../../../src/infrastructure/persistence/json/approval.repository');
const CheckpointRepository = require('../../../../src/infrastructure/persistence/json/checkpoint.repository');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const POSIX_SAFE_JSON = true;

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-isolation-'));
  const principalA = createPersistencePrincipal({
    tenantId: 'tenant-a', userId: 'user-a', role: 'user', sessionId: 'session-a'
  });
  const principalB = createPersistencePrincipal({
    tenantId: 'tenant-a', userId: 'user-b', role: 'user', sessionId: 'session-b'
  });
  return {
    directory,
    principalA,
    principalB,
    executions: new ExecutionRepository(path.join(directory, 'executions.json')),
    events: new EventRepository(path.join(directory, 'events.json')),
    approvals: new ApprovalRepository(path.join(directory, 'approvals.json')),
    checkpoints: new CheckpointRepository(path.join(directory, 'checkpoints.json'))
  };
}

test('JSON reads are user-scoped across executions, events, approvals, and checkpoints', { skip: !POSIX_SAFE_JSON }, async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.directory, 'executions.json'), JSON.stringify([
    { executionId: 'execution-a', tenantId: 'tenant-a', userId: 'user-a' },
    { executionId: 'execution-b', tenantId: 'tenant-a', userId: 'user-b' }
  ]));
  fs.writeFileSync(path.join(f.directory, 'events.json'), JSON.stringify([
    { id: 'event-a', executionId: 'execution-a', data: { tenantId: 'tenant-a', userId: 'user-a' } },
    { id: 'event-b', executionId: 'execution-b', data: { tenantId: 'tenant-a', userId: 'user-b' } }
  ]));
  fs.writeFileSync(path.join(f.directory, 'approvals.json'), JSON.stringify({
    'approval-a': { approvalId: 'approval-a', executionId: 'execution-a', tenantId: 'tenant-a', userId: 'user-a' },
    'approval-b': { approvalId: 'approval-b', executionId: 'execution-b', tenantId: 'tenant-a', userId: 'user-b' }
  }));
  fs.writeFileSync(path.join(f.directory, 'checkpoints.json'), JSON.stringify({
    'execution-a': { executionId: 'execution-a', snapshot: { tenantId: 'tenant-a', userId: 'user-a' } },
    'execution-b': { executionId: 'execution-b', snapshot: { tenantId: 'tenant-a', userId: 'user-b' } }
  }));

  assert.deepEqual(f.executions.findAll({ persistencePrincipal: f.principalA }).map(x => x.executionId), ['execution-a']);
  assert.deepEqual(f.events.findAll({ persistencePrincipal: f.principalA }).map(x => x.id), ['event-a']);
  assert.deepEqual((await f.approvals.findPending({ persistencePrincipal: f.principalA })).map(x => x.approvalId), ['approval-a']);
  assert.equal((await f.checkpoints.findLatest('execution-b', { persistencePrincipal: f.principalA })), null);
});

test('JSON writes require the principal owner and reject missing or conflicting identity', { skip: !POSIX_SAFE_JSON }, async () => {
  const f = fixture();

  assert.throws(
    () => f.executions.insert({ executionId: 'unowned', tenantId: 'tenant-a' }, { persistencePrincipal: f.principalA }),
    /userId|required|unowned/i
  );
  assert.throws(
    () => f.events.append({ id: 'event-b', data: { tenantId: 'tenant-a', userId: 'user-b' } }, { persistencePrincipal: f.principalA }),
    /user|principal|mismatch/i
  );
  await assert.rejects(
    f.approvals.save({
      approvalId: 'approval-b', executionId: 'execution-b', tenantId: 'tenant-a', userId: 'user-b'
    }, { persistencePrincipal: f.principalA }),
    /user|principal|mismatch/i
  );
  assert.throws(
    () => f.checkpoints.save({
      executionId: 'execution-a',
      tenantId: 'tenant-a',
      userId: 'user-a',
      metadata: { userId: 'user-b' }
    }, { persistencePrincipal: f.principalA }),
    /conflict|user/i
  );
});

test('unowned legacy rows are retained and conflicting rows fail closed', { skip: !POSIX_SAFE_JSON }, () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.directory, 'executions.json'), JSON.stringify([
    { executionId: 'legacy-unowned', tenantId: 'tenant-a' },
    { executionId: 'conflict', tenantId: 'tenant-a', userId: 'user-a', metadata: { userId: 'user-b' } }
  ]));

  assert.throws(
    () => f.executions.findAll({ persistencePrincipal: f.principalA, includeUnowned: true }),
    /conflict|identity/i
  );
  const retained = JSON.parse(fs.readFileSync(path.join(f.directory, 'executions.json'), 'utf8'));
  assert.equal(retained.length, 2);
  assert.equal(retained[0].userId, undefined);
});

test('JSON adapter rejects a tenant mismatch for the same user principal', { skip: !POSIX_SAFE_JSON }, async () => {
  const f = fixture();
  const sameUserOtherTenant = createPersistencePrincipal({
    tenantId: 'tenant-b', userId: 'user-a', role: 'user', sessionId: 'session-b'
  });
  const execution = {
    executionId: 'tenant-mismatch',
    tenantId: 'tenant-a',
    userId: 'user-a',
    metadata: { tenantId: 'tenant-a', userId: 'user-a' }
  };

  assert.throws(
    () => f.executions.insert(execution, {
      tenantId: 'tenant-a',
      persistencePrincipal: sameUserOtherTenant
    }),
    error => error.code === 'TENANT_PERSISTENCE_MISMATCH'
  );
  assert.throws(
    () => f.events.append({
      id: 'tenant-mismatch-event',
      data: { tenantId: 'tenant-a', userId: 'user-a' }
    }, {
      tenantId: 'tenant-a',
      persistencePrincipal: sameUserOtherTenant
    }),
    error => error.code === 'TENANT_PERSISTENCE_MISMATCH'
  );
  await assert.rejects(
    f.approvals.save({
      approvalId: 'tenant-mismatch-approval',
      executionId: 'tenant-mismatch',
      tenantId: 'tenant-a',
      userId: 'user-a'
    }, {
      tenantId: 'tenant-a',
      persistencePrincipal: sameUserOtherTenant
    }),
    error => error.code === 'TENANT_PERSISTENCE_MISMATCH'
  );
});
