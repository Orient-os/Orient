'use strict';

const repositories = {
  json: {
    tenantRecords: ['executions.json', 'events.json', 'approvals.json', 'checkpoints.json'],
    legacyRecords: ['idempotency.json'],
    recovery: ['Execution aggregate journal and temporary files']
  },
  sqlite: {
    tenantColumn: ['memories', 'memory_audit', 'workflows'],
    legacyRecords: ['approvals', 'checkpoints', 'events', 'executions', 'idempotency', 'workflow_leases'],
    recovery: ['SQLite write-ahead log and recovery artifacts'],
    schema: ['schema_migrations']
  },
  postgres: {
    tenantColumn: [
      'approvals', 'checkpoints', 'events', 'executions', 'execution_resume_leases', 'idempotency',
      'owner_chat_messages', 'owner_work_profiles', 'tenant_quota_limits', 'tenant_quota_reservations',
      'worker_nodes', 'workflow_dispatch_claims', 'workflow_leases', 'workflows'
    ],
    schema: ['schema_migrations']
  }
};

function deletionInventory(persistence, scope) {
  if (!Object.hasOwn(repositories, persistence)) {
    throw Object.assign(new Error('Unknown deletion inventory persistence mode'), { code: 'DATA_DELETE_MODE_UNSUPPORTED' });
  }

  const engine = repositories[persistence];
  const selective = scope.kind === 'tenant';
  const requiresOwnership = selective ? 'requires-ownership' : 'remove';
  const describe = (names, storage, ownership, handling) =>
    names.map(name => ({ name, storage, ownership, handling }));
  const filesystem = (names, ownership, handling) => describe(names, 'filesystem', ownership, handling);
  const stores = [
    ...describe(engine.tenantColumn || [], persistence, 'tenant-column', 'remove'),
    ...describe(engine.tenantRecords || [], persistence, 'record-identity', requiresOwnership),
    ...describe(engine.legacyRecords || [], persistence, 'legacy-or-related-record', requiresOwnership),
    ...describe(engine.recovery || [], persistence, 'recovery-artifact', 'resolve-before-delete'),
    ...describe(engine.schema || [], persistence, 'schema', 'preserve'),
    ...filesystem(['users.json'], 'installation', requiresOwnership),
    ...filesystem(['owner.json'], 'installation', 'revoke'),
    ...filesystem(['access-audit.jsonl', 'server-activity.jsonl', 'provider-consent.json', 'provider-models.json'],
      'installation', requiresOwnership),
    ...filesystem(['Personal workspaces'], 'record-identity', requiresOwnership),
    ...filesystem(['Project operation receipts'], 'record-identity', requiresOwnership),
    ...describe(['Runtime and website sessions'], 'process', 'account', 'revoke'),
    ...filesystem(['Agent action ledger', 'Existing backup archives'], 'installation', 'preserve')
  ];
  if (persistence !== 'sqlite') {
    stores.push(...filesystem(['memories.json', 'memory-audit.json'], 'record-identity', requiresOwnership));
    stores.push(...filesystem(['Memory transaction journal and temporary files'], 'recovery-artifact', 'resolve-before-delete'));
  }
  if (persistence !== 'postgres') {
    stores.push(...filesystem(['owner-chat-conversation.json', 'owner-work-profile.json'], 'installation', requiresOwnership));
  }

  return { persistence, scope, inspectionOnly: true, stores };
}

module.exports = deletionInventory;
