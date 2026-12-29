'use strict';

const { PERSISTENCE_CONTRACT_VERSION, CAPABILITY_STATUS } =
  require('../../../core/persistence/contracts/persistence-capability.constants');

const { SUPPORTED, DEGRADED, UNSUPPORTED } = CAPABILITY_STATUS;

function capability(status, guarantees = [], interfaces = []) {
  return Object.freeze({
    status,
    guarantees: Object.freeze([...guarantees]),
    interfaces: Object.freeze([...interfaces])
  });
}

// This registry is the only authority for adapter capability declarations.
// Adapters cannot add capabilities dynamically at runtime.
// Resume leases are tenant-scoped exclusion records identified by an opaque
// leaseId capability token. They do not claim owner identity, execution
// version, or fencing-token semantics.
const MANIFESTS = Object.freeze({
  json: Object.freeze({
    adapter: 'json',
    implementationVersion: '0.12.x',
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    guarantees: Object.freeze([
      'tenant.isolation',
      'execution.identity.stability',
      'execution.terminal.integrity',
      'idempotency.terminal.protection',
      'event.identity.idempotency'
    ]),
    capabilities: Object.freeze({
      'approval.durable': capability(SUPPORTED, ['approval.decision.atomicity'], [
        'approvals.findByExecution', 'approvals.findPending', 'approvals.save',
        'approvals.findById', 'approvals.consume', 'approvals.recordDecision'
      ]),
      'execution.resumeLease': capability(SUPPORTED, ['execution.resume.tenant-lease-exclusion'], [
        'checkpoints.acquireResumeLease', 'checkpoints.renewResumeLease',
        'checkpoints.releaseResumeLease'
      ]),
      'worker.fencing': capability(UNSUPPORTED),
      'workflow.durable': capability(UNSUPPORTED),
      'workflow.ephemeral': capability(DEGRADED, ['workflow.persistence.ephemeral']),
      'execution.cancellation': capability(SUPPORTED, ['execution.cancellation.durability'], ['executions.requestCancellation']),
      'execution.atomicCommit': capability(SUPPORTED, ['execution.aggregate.atomicity'], ['persistence.commitExecutionAggregate'])
    })
  }),
  sqlite: Object.freeze({
    adapter: 'sqlite',
    implementationVersion: '0.12.x',
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    guarantees: Object.freeze([
      'tenant.isolation',
      'execution.identity.stability',
      'execution.terminal.integrity',
      'idempotency.terminal.protection',
      'event.identity.idempotency'
    ]),
    capabilities: Object.freeze({
      'approval.durable': capability(SUPPORTED, ['approval.decision.atomicity'], [
        'approvals.findByExecution', 'approvals.findPending', 'approvals.save',
        'approvals.findById', 'approvals.consume', 'approvals.recordDecision'
      ]),
      'execution.resumeLease': capability(SUPPORTED, ['execution.resume.tenant-lease-exclusion'], [
        'checkpoints.acquireResumeLease', 'checkpoints.renewResumeLease',
        'checkpoints.releaseResumeLease'
      ]),
      'worker.fencing': capability(UNSUPPORTED),
      'workflow.durable': capability(SUPPORTED, ['workflow.state.durability'], [
        'workflows.save', 'workflows.findById', 'workflows.findAll',
        'workflowLeases.tryAcquire', 'workflowLeases.save',
        'workflowLeases.renewIfOwned', 'workflowLeases.findByWorkflowId',
        'workflowLeases.delete'
      ]),
      'workflow.ephemeral': capability(UNSUPPORTED),
      'execution.cancellation': capability(UNSUPPORTED),
      'execution.atomicCommit': capability(SUPPORTED, ['execution.aggregate.atomicity'], ['persistence.commitExecutionAggregate'])
    })
  }),
  postgres: Object.freeze({
    adapter: 'postgres',
    implementationVersion: '0.12.x',
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    guarantees: Object.freeze([
      'tenant.isolation',
      'execution.identity.stability',
      'execution.terminal.integrity',
      'idempotency.terminal.protection',
      'event.identity.idempotency'
    ]),
    capabilities: Object.freeze({
      'approval.durable': capability(SUPPORTED, ['approval.decision.atomicity'], [
        'approvals.findByExecution', 'approvals.findPending', 'approvals.save',
        'approvals.findById', 'approvals.consume', 'approvals.recordDecision'
      ]),
      'execution.resumeLease': capability(SUPPORTED, ['execution.resume.tenant-lease-exclusion'], [
        'checkpoints.acquireResumeLease', 'checkpoints.renewResumeLease',
        'checkpoints.releaseResumeLease'
      ]),
      'worker.fencing': capability(SUPPORTED, ['worker.lease.fencing'], [
        'workers.register', 'workers.heartbeat', 'workers.unregister', 'workers.findById',
        'workflowLeases.tryAcquire', 'workflowLeases.save', 'workflowLeases.renewIfOwned',
        'workflowLeases.assertCurrent', 'workflowLeases.delete'
      ]),
      'workflow.durable': capability(SUPPORTED, ['workflow.state.durability'], [
        'workflows.createWithEvents', 'workflows.save', 'workflows.findById', 'workflows.findAll',
        'workflowLeases.tryAcquire', 'workflowLeases.save',
        'workflowLeases.renewIfOwned', 'workflowLeases.findByWorkflowId',
        'workflowLeases.delete'
      ]),
      'workflow.ephemeral': capability(UNSUPPORTED),
      'execution.cancellation': capability(SUPPORTED, ['execution.cancellation.durability'], ['executions.requestCancellation']),
      'execution.atomicCommit': capability(UNSUPPORTED)
    })
  })
});

function getPersistenceManifest(adapter) {
  return MANIFESTS[adapter] || null;
}

module.exports = { MANIFESTS, getPersistenceManifest };
