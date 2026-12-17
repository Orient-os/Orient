class ExecutionPersistenceCoordinator {
  constructor({ persistence = null, tenantId = 'local', persistedEventOffsets = null, progressHub = null } = {}) {
    this.persistence = persistence;
    this.tenantId = tenantId || 'local';
    this.persistedEventOffsets = persistedEventOffsets || new WeakMap();
    this.progressHub = progressHub;
  }

  persistEvents(context, persistencePrincipal = null) {
    if (!this.persistence?.events || !context) return [];

    const events = Array.isArray(context.events) ? context.events : [];
    if (!events.length) return [];

    const scopedEvents = events.map(event => ({
      ...event,
      data: {
        ...(event.data || {}),
        tenantId: context.tenantId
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

  async checkpoint(context, mode = 'update', reason = 'runtime_checkpoint', persistencePrincipal = null) {
    if (!context) throw new TypeError('context is required');

    if (typeof this.persistence?.commitExecutionAggregate !== 'function') {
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
    let offset = this.persistedEventOffsets.get(context) || 0;
    if (offset > events.length) offset = 0;

    const pendingEvents = events.slice(offset).map(event => ({
      ...event,
      data: {
        ...(event.data || {}),
        tenantId: context.tenantId
      }
    }));

    const options = {
      reason,
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    };

    const committed = await this.persistence.commitExecutionAggregate({
      execution: snapshot,
      executionMode: mode,
      events: pendingEvents,
      checkpoint: snapshot,
      options
    });

    const persistedEvents = committed.events;
    this.persistedEventOffsets.set(context, events.length);

    if (this.progressHub && Array.isArray(persistedEvents) && persistedEvents.length) {
      try {
        this.progressHub.publish({
          tenantId: context.tenantId,
          executionId: context.executionId,
          events: persistedEvents
        });
      } catch {}
    }

    return {
      snapshot: committed.snapshot,
      events: persistedEvents,
      eventCount: persistedEvents.length,
      checkpoint: committed.checkpoint
    };
  }
}

module.exports = ExecutionPersistenceCoordinator;
