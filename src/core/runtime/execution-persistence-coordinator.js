const { proofFor, validateCheckpoint, uncertain } = require('../execution/project-confirmation');
const { CAPABILITY_STATUS } = require('../persistence/contracts/persistence-capability.constants');

class ExecutionPersistenceCoordinator {
  constructor({ projectReviewStore = null, persistence = null, tenantId = 'local', persistedEventOffsets = null, progressHub = null, persistenceCapabilities = null } = {}) {
    this.projectReviewStore = projectReviewStore;
    this.persistence = persistence;
    this.tenantId = tenantId || 'local';
    this.persistedEventOffsets = persistedEventOffsets || new WeakMap();
    this.progressHub = progressHub;
    this.persistenceCapabilities = persistenceCapabilities;
  }

  usesAtomicCommit() {
    const declaration = this.persistenceCapabilities?.capabilities?.['execution.atomicCommit'];
    if (declaration) return declaration.status === CAPABILITY_STATUS.SUPPORTED;
    return typeof this.persistence?.commitExecutionAggregate === 'function';
  }

  persistEvents(context, persistencePrincipal = null) {
    if (!this.persistence?.events || !context) return [];

    const events = Array.isArray(context.events) ? context.events : [];
    if (!events.length) return [];

    const scopedEvents = events.map(event => ({
      ...event,
      data: {
        ...(event.data || {}),
        tenantId: context.tenantId,
        userId: event.data?.userId ?? context.userId
      }
    }));

    return this.persistence.events.appendMany(scopedEvents, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
  }

  async persistExecution(context, mode = 'update', persistencePrincipal = null) {
    if (!this.persistence?.executions) return null;

    const snapshot = context.snapshot();
    if (snapshot.tenantId && snapshot.tenantId !== this.tenantId) {
      throw Object.assign(
        new Error('Execution tenant does not match runtime tenant'),
        { code: 'TENANT_CONTEXT_MISMATCH' }
      );
    }

    if (mode === 'insert') {
      return this.persistence.executions.insert(snapshot, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
    }

    return this.persistence.executions.update(
      snapshot.executionId,
      snapshot,
      { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
    );
  }

  async checkpoint(context, mode = 'update', reason = 'runtime_checkpoint', persistencePrincipal = null, approvalConsumption = null) {
    if (!context) throw new TypeError('context is required');

    if (approvalConsumption) {
      if (typeof this.persistence?.commitApprovalStepStart !== 'function') {
        throw Object.assign(new Error('The persistence adapter must commit approval and checkpoint together'), {
          code: 'APPROVAL_ATOMIC_CHECKPOINT_REQUIRED', status: 503
        });
      }
      const checkpoint = await this.persistence.commitApprovalStepStart(context.snapshot(), {
        reason, tenantId: this.tenantId, persistencePrincipal, approvalConsumption
      });
      return { checkpoint, approvalConsumed: true };
    }

    const proof = proofFor(context);
    if (proof?.reviewReason) {
      if (!this.projectReviewStore) throw uncertain();
      const options = { tenantId: this.tenantId, persistencePrincipal };
      const latest = await this.persistence.checkpoints.findLatest(context.executionId, options);
      const start = latest?.snapshot;
      const target = start?.steps?.at(-1);
      if (!target || target.projectReservationId !== proof.row.id ||
          target.operationId !== proof.row.operationId || !target.attemptId ||
          target.attemptId !== context.steps.at(-1)?.attemptId) throw uncertain();
      return this.projectReviewStore.commit(
        this.persistence, start, proof.reviewReason, options);
    }
    const specialized = proof && typeof this.persistence?.commitProjectDecision === 'function';
    if (!specialized && !this.usesAtomicCommit()) {
      if (proof) throw uncertain();
      return this.checkpointWithLegacyPersistence(context, mode, reason, persistencePrincipal);
    }

    if (!specialized && typeof this.persistence?.commitExecutionAggregate !== 'function') {
      throw Object.assign(
        new Error('Persistence adapter does not support atomic execution aggregate commits'),
        { code: 'ATOMIC_EXECUTION_COMMIT_UNSUPPORTED' }
      );
    }

    const snapshot = context.snapshot();
    if (snapshot.tenantId && snapshot.tenantId !== this.tenantId) {
      throw Object.assign(
        new Error('Execution tenant does not match runtime tenant'),
        { code: 'TENANT_CONTEXT_MISMATCH' }
      );
    }

    const events = Array.isArray(context.events) ? context.events : [];
    const owner = proof?.live || context;
    let offset = this.persistedEventOffsets.get(owner) || 0;
    if (offset > events.length) offset = 0;

    const pendingEvents = events.slice(offset).map(event => ({
      ...event,
      data: {
        ...(event.data || {}),
        tenantId: context.tenantId,
        userId: event.data?.userId ?? context.userId
      }
    }));

    const options = {
      reason,
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    };

    if (proof) {
      options.projectDecision = proof.row;
      options.projectTerminal = Boolean(proof.terminal);
    }
    const method = specialized ? 'commitProjectDecision' : 'commitExecutionAggregate';
    const committed = await this.persistence[method]({
      execution: snapshot,
      executionMode: mode,
      events: pendingEvents,
      checkpoint: snapshot,
      options
    });

    const persistedEvents = committed.events;
    if (proof) validateCheckpoint(committed, context, proof.row, proof.terminal);
    const acknowledge = () => {
      this.persistedEventOffsets.set(owner, events.length);

      if (this.progressHub && Array.isArray(persistedEvents) && persistedEvents.length) {
        try {
          this.progressHub.publish({
            tenantId: context.tenantId,
            executionId: context.executionId,
            events: persistedEvents
          });
        } catch {}
      }
    };
    // A caller can still lose the acknowledgement after the adapter returns.
    // Delay publication and the offset until the loop accepts the receipt.
    if (proof) proof.acknowledge = acknowledge;
    else acknowledge();

    return {
      snapshot: committed.snapshot,
      events: persistedEvents,
      eventCount: persistedEvents.length,
      checkpoint: committed.checkpoint
    };
  }

  async checkpointWithLegacyPersistence(context, mode = 'update', reason = 'runtime_checkpoint', persistencePrincipal = null) {
    const snapshot = (await this.persistExecution(context, mode, persistencePrincipal)) || context.snapshot();
    const events = Array.isArray(context.events) ? context.events : [];
    let offset = this.persistedEventOffsets.get(context) || 0;

    if (offset > events.length) offset = 0;

    const pendingEvents = events.slice(offset).map(event => ({
      ...event,
      data: {
        ...(event.data || {}),
        tenantId: context.tenantId,
        userId: event.data?.userId ?? context.userId
      }
    }));

    let persistedEvents = [];
    if (pendingEvents.length && this.persistence?.events?.appendMany) {
      persistedEvents = await this.persistence.events.appendMany(
        pendingEvents,
        { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
      );
    }

    if (this.progressHub && Array.isArray(persistedEvents) && persistedEvents.length) {
      try {
        this.progressHub.publish({
          tenantId: context.tenantId,
          executionId: context.executionId,
          events: persistedEvents
        });
      } catch {}
    }

    this.persistedEventOffsets.set(context, events.length);

    let durableCheckpoint = null;
    if (this.persistence?.checkpoints?.save) {
      durableCheckpoint = this.persistence.checkpoints.save(
        snapshot,
        { reason, tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
      );
    }

    const eventsResult = persistedEvents?.then ? await persistedEvents : persistedEvents;
    const checkpointResult = durableCheckpoint?.then ? await durableCheckpoint : durableCheckpoint;

    return {
      snapshot,
      events: eventsResult,
      eventCount: eventsResult.length,
      checkpoint: checkpointResult
    };
  }
}

module.exports = ExecutionPersistenceCoordinator;
