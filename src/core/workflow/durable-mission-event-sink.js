const crypto = require('crypto');
const { applyEventDataPolicy } = require('../security/event-data-policy');
const {
  assertPrincipalTenant,
  assertUserPersistencePrincipal,
  assertRecordBelongsToPrincipal
} = require('../security/persistence-principal');

const TYPE_MAP = Object.freeze({
  'workflow.step.started': 'workflow.step.running',
  'workflow.state.changed': 'workflow.state.changed',
  'workflow.approval.required': 'workflow.approval.required',
  'workflow.step.completed': 'workflow.step.completed',
  'workflow.step.failed': 'workflow.step.failed',
  'workflow.retry.scheduled': 'workflow.step.retry',
  'workflow.recovered': 'workflow.recovered',
  'workflow.compensation.started': 'workflow.compensation.started',
  'workflow.compensation.action': 'workflow.compensation.action',
  'workflow.compensation.completed': 'workflow.compensation.completed',
  'workflow.compensation.failed': 'workflow.compensation.failed'
});

class DurableMissionEventSink {
  constructor({ eventRepository, workflowRepository = null, tenantId = 'local', clock = () => new Date() } = {}) {
    if (!eventRepository || typeof eventRepository.appendMissionEvent !== 'function') {
      throw new TypeError('eventRepository with appendMissionEvent is required');
    }
    this.eventRepository = eventRepository;
    this.workflowRepository = workflowRepository;
    this.tenantId = tenantId || 'local';
    this.clock = clock;
  }

  _event(instance, type, data = {}, { eventId = null, timestamp = null } = {}) {
    return {
      id: eventId || crypto.randomUUID(),
      aggregateId: instance.workflowId,
      executionId: instance.workflowId,
      type,
      timestamp: timestamp || new Date(this.clock()).toISOString(),
      data: applyEventDataPolicy(type, { ...data, tenantId: instance.tenantId || this.tenantId })
    };
  }

  async append(instance, type, data = {}, { persist = true, workerPrincipal = null, persistencePrincipal = null, eventId = null, timestamp = null } = {}) {
    const tenantId = instance.tenantId || this.tenantId;
    const event = this._event(instance, type, data, { eventId, timestamp });
    let persisted;
    try {
      if (workerPrincipal && persistencePrincipal) {
        throw Object.assign(new Error('Mission event writes must use either worker lease authority or owner authority, not both'), {
          code: 'MISSION_EVENT_AUTHORITY_AMBIGUOUS'
        });
      }
      if (persistencePrincipal) {
        const principal = assertUserPersistencePrincipal(assertPrincipalTenant(persistencePrincipal, tenantId));
        assertRecordBelongsToPrincipal(instance, principal, { forWrite: true });
        event.data.userId = principal.userId;
      }
      persisted = await this.eventRepository.appendMissionEvent(event, {
        tenantId,
        ...(workerPrincipal ? { workerPrincipal } : {}),
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      });
    } catch (error) {
      error.code = error.code || 'MISSION_EVENT_PERSISTENCE_FAILED';
      throw error;
    }
    if (persist && this.workflowRepository?.save) {
      try {
        await this.workflowRepository.save(instance, tenantId, {
          ...(workerPrincipal ? { workerPrincipal } : {}),
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        });
      } catch (error) {
        error.code = error.code || 'MISSION_STATE_PERSISTENCE_FAILED_AFTER_EVENT';
        error.missionEventId = persisted.id;
        error.missionEventSequence = persisted.sequence;
        throw error;
      }
    }
    return persisted;
  }

  async recordCreation(instance, { persistencePrincipal = null } = {}) {
    const created = this._event(instance, 'workflow.created', {
      workflowId: instance.workflowId,
      tenantId: instance.tenantId,
      userId: instance.userId,
      workspaceId: instance.workspaceId,
      createdAt: instance.createdAt,
      metadata: instance.metadata,
      definition: instance.definition.toJSON(),
      input: instance.input
    });
    const queued = this._event(instance, 'workflow.state.changed', {
      from: 'CREATED', to: instance.state, deadlineAt: instance.deadlineAt, metadata: instance.metadata
    });
    if (typeof this.workflowRepository?.createWithEvents === 'function') {
      return this.workflowRepository.createWithEvents(instance, [created, queued], { persistencePrincipal });
    }
    // JSON/SQLite use event-first recovery rather than claiming PostgreSQL-grade atomicity.
    // Owner-scoped multi-user creation remains fail-closed unless the backend can transact both stores.
    if (persistencePrincipal) {
      throw Object.assign(new Error('This persistence backend cannot atomically enforce owner-scoped workflow creation'), { code: 'WORKFLOW_ATOMIC_CREATION_REQUIRED' });
    }
    if (typeof this.workflowRepository?.save !== 'function') {
      throw Object.assign(new Error('Durable workflow snapshot storage is required'), { code: 'WORKFLOW_STORAGE_REQUIRED' });
    }
    await this.eventRepository.appendMissionEvent(created, { tenantId: instance.tenantId || this.tenantId });
    await this.eventRepository.appendMissionEvent(queued, { tenantId: instance.tenantId || this.tenantId });
    return this.workflowRepository.save(instance, instance.tenantId || this.tenantId);
  }

  recordCreated(instance, options = {}) {
    return this.append(instance, 'workflow.created', {
      workflowId: instance.workflowId, tenantId: instance.tenantId, userId: instance.userId,
      workspaceId: instance.workspaceId, createdAt: instance.createdAt, metadata: instance.metadata,
      definition: instance.definition.toJSON(), input: instance.input
    }, { ...options, persist: false });
  }

  recordState(instance, from, to, options = {}) {
    return this.append(instance, 'workflow.state.changed', {
      from, to, deadlineAt: instance.deadlineAt, metadata: instance.metadata
    }, options);
  }

  recordSnapshot(instance, reason = 'workflow_reconciliation', options = {}) {
    return this.append(instance, 'workflow.snapshot.replaced', {
      reason,
      snapshot: instance.toJSON()
    }, options);
  }

  recordWorkerEvent(instance, event) {
    const type = TYPE_MAP[event?.type];
    if (!type) return null;
    const payload = event.payload || {};
    return this.append(instance, type, {
      ...payload,
      ...(type === 'workflow.step.completed' ? {
        result: instance.steps[payload.stepId]?.result ?? null
      } : {}),
      ...(type === 'workflow.step.failed' ? {
        error: instance.steps[payload.stepId]?.error ?? payload.error ?? null
      } : {}),
      ...(type === 'workflow.step.running' ? {
        attempt: instance.steps[payload.stepId]?.attempts ?? payload.attempt ?? 0
      } : {})
    }, {
      workerPrincipal: event?.workerPrincipal || null,
      eventId: event?.eventId || null,
      timestamp: event?.timestamp || null
    });
  }

  async reconstruct(workflowId, tenantId = this.tenantId, { persistencePrincipal = null } = {}) {
    const events = await this.eventRepository.findByAggregateId(workflowId, {
      tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
    if (!events.length) return null;
    const Projection = require('./mission-event-projection');
    return new Projection({ clock: this.clock }).rebuild(events);
  }
}

module.exports = DurableMissionEventSink;
