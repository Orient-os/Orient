const {
  checkDecision,
  validateCheckpoint,
  requireMatch,
  assertStepStartPrincipal,
  assertConsumableStepApproval,
  PostgresDatabase,
  PostgresTenantQuotaRepository,
  PostgresWorkerRegistryRepository,
  PostgresOwnerChatConversationRepository,
  PostgresOwnerWorkProfileRepository,
  withPersistencePrincipal,
} = require('./postgres-repository-shared');

const PostgresExecutionRepository = require('./postgres-execution-repository');
const PostgresEventRepository = require('./postgres-event-repository');
const PostgresIdempotencyRepository = require('./postgres-idempotency-repository');
const PostgresCheckpointRepository = require('./postgres-checkpoint-repository');
const PostgresWorkflowRepository = require('./postgres-workflow-repository');
const PostgresWorkflowLeaseRepository = require('./postgres-workflow-lease-repository');
const PostgresApprovalRepository = require('./postgres-approval-repository');

class PostgresPersistence {
  constructor({ pool, schema } = {}) {
    this.isAsync = true;
    this.db = pool instanceof PostgresDatabase ? pool : new PostgresDatabase({ pool, schema });
    this.executions = new PostgresExecutionRepository(this.db);
    this.events = new PostgresEventRepository(this.db);
    this.idempotency = new PostgresIdempotencyRepository(this.db);
    this.checkpoints = new PostgresCheckpointRepository(this.db);
    this.workers = new PostgresWorkerRegistryRepository(this.db);
    this.workflows = new PostgresWorkflowRepository(this.db, this.workers);
    this.workflows.eventRepository = this.events;
    this.workflowLeases = new PostgresWorkflowLeaseRepository(this.db);
    this.approvals = new PostgresApprovalRepository(this.db);
    this.tenantQuotas = new PostgresTenantQuotaRepository(this.db);
    this.ownerChat = new PostgresOwnerChatConversationRepository(this.db);
    this.ownerProfile = new PostgresOwnerWorkProfileRepository(this.db);
    this.workers = new PostgresWorkerRegistryRepository(this.db);
  }

  // This operation is limited to a bound project step. It is not a
  // declaration of general execution.atomicCommit support.
  async commitProjectDecision({ execution, events, checkpoint, options }) {
    const principal = assertStepStartPrincipal(execution, options);
    const { tenantId, projectDecision: row } = options;
    return this.db.transactionWithPrincipal(principal, async client => {
      await client.query('SET LOCAL synchronous_commit = on');
      const current = await client.query(
        "SELECT payload FROM executions WHERE execution_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3 FOR UPDATE",
        [execution.executionId, tenantId, principal.userId]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [execution.executionId]);
      const latest = await client.query(
        'SELECT snapshot FROM checkpoints WHERE execution_id=$1 AND tenant_id=$2 ORDER BY sequence DESC LIMIT 1 FOR UPDATE',
        [execution.executionId, tenantId]);
      const reservation = await client.query(
        'SELECT payload FROM idempotency WHERE key=$1 AND tenant_id=$2 AND status=$3 FOR UPDATE',
        [row.key, tenantId, row.status]);
      const decision = execution.steps.find(s => s.operationId === row.key);
      const prior = options.projectTerminal ? await client.query(
        'SELECT payload FROM events WHERE tenant_id=$1 AND execution_id=$2 AND event_id=$3 FOR UPDATE',
        [tenantId, execution.executionId, decision.projectDecision.eventId]) : null;
      checkDecision(execution, options, current.rows[0]?.payload, latest.rows[0]?.snapshot,
        reservation.rows[0]?.payload, prior?.rows.map(record => record.payload));
      const bound = {
        transactionWithPrincipal(actor, work) {
          requireMatch(actor === principal);
          return work(client);
        }
      };
      const result = {
        snapshot: await new PostgresExecutionRepository(bound).update(execution.executionId, execution, options),
        events: await new PostgresEventRepository(bound).appendMany(events, options),
        checkpoint: await this.checkpoints.save(checkpoint, { ...options, transactionClient: client })
      };
      validateCheckpoint(result, execution, row, options.projectTerminal);
      return result;
    });
  }

  async commitApprovalStepStart(snapshot, options) {
    const principal = assertStepStartPrincipal(snapshot, options);
    const { tenantId, approvalConsumption } = options;
    let readyToCommit = false;
    try {
      return await withPersistencePrincipal(this.db, principal, tenantId, 'Approval checkpoint principal', async client => {
        const result = await client.query(
          'SELECT * FROM approvals WHERE approval_id=$1 AND tenant_id=$2 FOR UPDATE',
          [approvalConsumption.approvalId, tenantId]
        );
        const approval = result.rows[0] ? this.approvals.mapRow(result.rows[0]) : null;
        const usedAt = assertConsumableStepApproval(approval, snapshot, tenantId, approvalConsumption);
        const consumed = await client.query(
          'UPDATE approvals SET used=TRUE,used_at=$1 WHERE approval_id=$2 AND tenant_id=$3 AND used=FALSE AND expires_at>$1',
          [usedAt, approval.approvalId, tenantId]
        );
        if (consumed.rowCount !== 1) {
          throw Object.assign(new Error('Approval could not be consumed'), { code: 'APPROVAL_CONSUME_FAILED' });
        }
        const checkpoint = await this.checkpoints.save(snapshot, { ...options, transactionClient: client });
        readyToCommit = true;
        return checkpoint;
      });
    } catch (error) {
      if (readyToCommit) error.recoveryRequired = true;
      throw error;
    }
  }

  // Low-level legacy initializer retained for existing isolated-schema callers.
  initialize() {
    return this.db.initialize();
  }

  checkSchemaForRuntime() {
    return this.db.checkSchemaForRuntime();
  }

  health() {
    return {
      adapter: 'postgres',
      ready: true,
      repositories: {
        executions: true,
        events: true,
        idempotency: true,
        checkpoints: true,
        workflows: true,
        workflowLeases: true,
        approvals: true,
        tenantQuotas: true,
        ownerChat: true,
        ownerProfile: true,
        workers: true
      }
    };
  }
}

module.exports = {
  PostgresPersistence,
  PostgresExecutionRepository,
  PostgresEventRepository,
  PostgresIdempotencyRepository,
  PostgresCheckpointRepository,
  PostgresWorkflowRepository,
  PostgresWorkflowLeaseRepository,
  PostgresApprovalRepository,
  PostgresWorkerRegistryRepository,
  PostgresOwnerChatConversationRepository,
  PostgresOwnerWorkProfileRepository
};
