'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const createPersistence = require('../../../src/infrastructure/persistence/persistence-factory');
const ActionAuditLedger = require('../../../src/infrastructure/security/action-audit-ledger');
const OwnerAuthService = require('../../../src/core/security/owner-auth-service');
const createServer = require('../../../src/interfaces/http/server');
const {
  createPersistencePrincipal, assertRecordBelongsToPrincipal
} = require('../../../src/core/security/persistence-principal');

const own = 'principal-private-fixture';
const other = 'conflicting-private-fixture';
const tenantId = 'local';
const persistencePrincipal = createPersistencePrincipal({ tenantId, userId: own, role: 'user', sessionId: 'read-session' });

for (const persistenceMode of ['json', 'sqlite']) {
  test(persistenceMode + ' reports and excludes conflicting tasks and events while returning valid records to their caller', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-identity-audit-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const ledger = new ActionAuditLedger(path.join(root, 'actions.jsonl'));
    const writes = [];
    const runtime = createPersistence({ persistenceMode, agentDataDirectory: root }, {
      onIdentityConflict(diagnostic) {
        writes.push(ledger.record({ type: 'persistence.identity-conflict', ...diagnostic }));
      }
    });
    t.after(() => runtime.close());

    const execution = { executionId: randomUUID(), tenantId, userId: own, metadata: { tenantId, userId: own } };
    const conflict = {
      executionId: randomUUID(), tenantId, userId: own,
      metadata: { tenantId, userId: other }, input: 'private-task-content'
    };
    const event = {
      id: randomUUID(), executionId: execution.executionId, type: 'execution.created',
      timestamp: new Date().toISOString(), data: { tenantId, userId: own }
    };
    const conflictingEvent = {
      ...event, id: randomUUID(), userId: other, data: { ...event.data, content: 'private-event-content' }
    };
    const { db, executions, events } = runtime.adapter;
    if (persistenceMode === 'json') {
      await fs.writeFile(path.join(root, 'executions.json'), JSON.stringify([execution, conflict]));
      await fs.writeFile(path.join(root, 'events.json'), JSON.stringify([event, conflictingEvent]));
    } else {
      for (const record of [execution, conflict]) db.run(
        'INSERT INTO executions(execution_id,payload,updated_at) VALUES(?,?,?)',
        [record.executionId, JSON.stringify(record), event.timestamp]
      );
      for (const record of [event, conflictingEvent]) db.run(
        'INSERT INTO events(event_id,tenant_id,execution_id,type,timestamp,payload) VALUES(?,?,?,?,?,?)',
        [record.id, tenantId, record.executionId, record.type, record.timestamp, JSON.stringify(record)]
      );
    }
    const options = { tenantId, persistencePrincipal };
    assert.deepEqual(executions.findAll(options).map(record => record.executionId), [execution.executionId]);
    assert.deepEqual(events.findByExecutionId(execution.executionId, options).map(record => record.id), [event.id]);
    assert.throws(() => assertRecordBelongsToPrincipal(conflict, persistencePrincipal,
      { forWrite: true, skipConflictingIdentity: true }), { code: 'PERSISTENCE_IDENTITY_CONFLICT' });
    await Promise.all(writes);

    const password = 'owner-identity-diagnostic-fixture';
    const server = createServer({
      agentRoutes: {}, memoryRoutes: {}, actionAudit: ledger, ownerAuth: new OwnerAuthService({ password })
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const denied = await fetch(origin + '/owner/action-audit');
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    const login = await fetch(origin + '/owner/login', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    assert.equal(login.status, 200);
    await login.arrayBuffer();
    const response = await fetch(origin + '/owner/action-audit', {
      headers: { Cookie: login.headers.get('set-cookie').split(';', 1)[0] }
    });
    assert.equal(response.status, 200);
    const evidence = await response.json();
    assert.deepEqual(evidence.events.map(({ recordType, recordId, code }) => [recordType, recordId, code]).sort(), [
      ['event', conflictingEvent.id, 'PERSISTENCE_IDENTITY_CONFLICT'],
      ['execution', conflict.executionId, 'PERSISTENCE_IDENTITY_CONFLICT']
    ]);
    assert.doesNotMatch(JSON.stringify(evidence), /principal-private|conflicting-private|private-(task|event)-content/);
  });
}
