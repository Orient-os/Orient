const { assertExpected, checkLocalDecision, validateCheckpoint, requireMatch } = require('../project-decision');
const crypto = require('crypto');

const TERMINAL_EXECUTION_STATUSES = ['completed', 'failed', 'cancelled'];

function terminalOutcome(execution) {
  const terminalEvents = (Array.isArray(execution.events) ? execution.events : [])
    .filter(event => ['execution.completed', 'execution.failed', 'execution.cancelled'].includes(event?.type))
    .map(event => ({ type: event.type, data: event.data || {} }));
  const failedSteps = execution.status === 'failed'
    ? (Array.isArray(execution.steps) ? execution.steps : [])
        .filter(step => step?.status === 'failed')
        .map(step => ({
          step: step.step,
          planRevision: step.planRevision || 1,
          tool: step.tool || null,
          error: step.error || null
        }))
    : [];

  const outcome = {
    status: execution.status,
    result: execution.result ?? null,
    completedAt: execution.completedAt ?? null,
    cancellationRequested: Boolean(execution.cancellationRequested),
    cancellationReason: execution.cancellationReason ?? null,
    terminalEvents,
    failureDetails: execution.status === 'failed'
      ? {
          errors: execution.agentState?.errors || [],
          failedSteps
        }
      : null
  };

  // Compare the persisted JSON representation, not transient undefined values
  // or runtime-only object details that disappear at the storage boundary.
  return JSON.parse(JSON.stringify(outcome));
}

function terminalConflict(currentStatus, requestedStatus) {
  const error = new Error(`Execution is already terminal (${currentStatus}) and rejects conflicting outcome ${requestedStatus}`);
  error.code = 'EXECUTION_TERMINAL_CONFLICT';
  error.status = 409;
  return error;
}
const { isDeepStrictEqual } = require('node:util');
const { hasPersonalTaskId } = require('../../../core/execution/personal-task-id');
const { assertExecutionIdentityUnchanged, preserveExecutionIdentity } = require('../execution-identity');
const SqliteDatabase = require('./sqlite-database');
const { SqliteWorkflowRepository, SqliteWorkflowLeaseRepository } = require('./workflow.repository');
const { SqliteMemoryRepository, SqliteMemoryAuditRepository } = require('./memory.repository');
const { assertStepStartPrincipal, assertConsumableStepApproval } = require('../approval-step-start');
const { assertPrincipalTenant, resolveRecordUserId, assertUserPersistencePrincipal, assertRecordBelongsToPrincipal } = require('../../../core/security/persistence-principal');
const SqliteMemoryTransactionCoordinator = require('./memory-transaction-coordinator');

class SqliteExecutionRepository {
  constructor(db, onIdentityConflict = null) {
    this.db = db;
    this.onIdentityConflict = onIdentityConflict;
  }

  normalize(execution) {
    const now = new Date().toISOString();
    return {
      ...execution,
      id: execution.id || execution.executionId || crypto.randomUUID(),
      executionId: execution.executionId || execution.id || crypto.randomUUID(),
      executionVersion: Number(execution.executionVersion || 1),
      tenantId: execution.tenantId ?? execution.metadata?.tenantId ?? null,
      userId: execution.userId ?? execution.metadata?.userId ?? null,
      workspaceId: execution.workspaceId ?? execution.metadata?.workspaceId ?? null,
      status: execution.status || 'created',
      agentLifecycle: execution.agentLifecycle || 'created',
      metadata: execution.metadata && typeof execution.metadata === 'object' ? { ...execution.metadata } : {},
      steps: Array.isArray(execution.steps) ? [...execution.steps] : [],
      observations: Array.isArray(execution.observations) ? [...execution.observations] : [],
      events: Array.isArray(execution.events) ? [...execution.events] : [],
      updatedAt: execution.updatedAt || now
    };
  }

  findById(executionId, { tenantId = null, persistencePrincipal = null } = {}) {
    const principal = persistencePrincipal ? assertPrincipalTenant(persistencePrincipal, tenantId) : null;
    const rows = this.db.query('SELECT payload FROM executions WHERE execution_id = ? LIMIT 1', [executionId]);
    if (!rows.length) return null;
    const item = JSON.parse(rows[0].payload);
    if (principal) return this.matchesReadScope(item, principal) ? item : null;
    return tenantId && item.metadata?.tenantId !== tenantId && !(tenantId === 'local' && !item.metadata?.tenantId) ? null : item;
  }

  matchesReadScope(item, principal) {
    if (item.tenantId && item.metadata?.tenantId && item.tenantId !== item.metadata.tenantId) return false;
    return (item.tenantId ?? item.metadata?.tenantId ?? 'local') === principal.tenantId &&
      assertRecordBelongsToPrincipal(item, principal, {
        skipConflictingIdentity: true, recordType: 'execution', onIdentityConflict: this.onIdentityConflict
      });
  }

  findAll({ tenantId = null, persistencePrincipal = null } = {}) {
    const principal = persistencePrincipal ? assertPrincipalTenant(persistencePrincipal, tenantId) : null;
    const items = this.db.query('SELECT payload FROM executions ORDER BY updated_at DESC, execution_id DESC')
      .map(row => JSON.parse(row.payload));
    return items.filter(item => principal ? this.matchesReadScope(item, principal)
      : !tenantId || item.metadata?.tenantId === tenantId || (tenantId === 'local' && !item.metadata?.tenantId));
  }

  findPage({ tenantId = null, limit = 50, offset = 0, persistencePrincipal = null, personalTasksOnly = false } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 10000)) : 0;
    if (personalTasksOnly) {
      const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
      if (principal.role !== 'user') throw new Error('USER_AUTH_REQUIRED');
      // Keep one snapshot for the count and page. Apply the same ownership
      // checks as findAll, but keep at most one page of decoded payloads.
      const executions = [];
      let total = 0;
      for (const row of this.db.iterate('SELECT payload FROM executions ORDER BY updated_at DESC, execution_id DESC')) {
        const item = JSON.parse(row.payload);
        if (!this.matchesReadScope(item, principal) || !hasPersonalTaskId(item)) continue;
        if (total >= boundedOffset && executions.length < boundedLimit) executions.push(item);
        total++;
      }
      return { total, limit: boundedLimit, offset: boundedOffset, executions };
    }
    if (persistencePrincipal) {
      const tasks = this.findAll({ tenantId, persistencePrincipal });
      return { total: tasks.length, limit: boundedLimit, offset: boundedOffset,
        executions: tasks.slice(boundedOffset, boundedOffset + boundedLimit) };
    }
    let where = '';
    const params = [];
    if (tenantId) {
      where = tenantId === 'local'
        ? " WHERE (json_extract(payload, '$.metadata.tenantId') = ? OR json_extract(payload, '$.metadata.tenantId') IS NULL)"
        : " WHERE json_extract(payload, '$.metadata.tenantId') = ?";
      params.push(tenantId);
    }
    const total = Number(this.db.query('SELECT COUNT(*) AS total FROM executions' + where, params)[0]?.total || 0);
    const rows = this.db.query('SELECT payload FROM executions' + where + ' ORDER BY updated_at DESC, execution_id DESC LIMIT ? OFFSET ?', [...params, boundedLimit, boundedOffset]);
    return { total, limit: boundedLimit, offset: boundedOffset, executions: rows.map(row => JSON.parse(row.payload)) };
  }


  findByGoalId(goalId, { tenantId = null } = {}) {
    return this.findAll({ tenantId }).filter(item => item.goalId === goalId);
  }

  insert(execution, { tenantId = null } = {}) {
    require('../project-review-v2').guard(null, execution);
    const normalized = this.normalize(execution);
    if (tenantId && normalized.metadata?.tenantId !== tenantId) throw new Error('Execution tenant mismatch');
    const exists = this.findById(normalized.executionId, { tenantId });
    if (exists) throw new Error(`Execution already exists: ${normalized.executionId}`);
    this.db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?, ?, ?)', [normalized.executionId, JSON.stringify(normalized), normalized.updatedAt]);
    return normalized;
  }

  update(executionId, patch, { tenantId = null } = {}) {
    const current = this.findById(executionId, { tenantId });
    if (!current) return null;
    assertExecutionIdentityUnchanged(current, patch);
    require('../project-review-v2').guard(current, patch);

    if (TERMINAL_EXECUTION_STATUSES.includes(current.status)) {
      const requested = this.normalize({ ...current, ...patch, id: current.id, executionId: current.executionId });
      if (requested.status === current.status &&
          isDeepStrictEqual(terminalOutcome(current), terminalOutcome(requested))) return current;
      throw terminalConflict(current.status, requested.status);
    }
    if (current.cancellationRequested && ['completed', 'failed'].includes(patch.status)) return current;

    const updated = this.normalize({ ...current, ...patch, ...preserveExecutionIdentity(current, patch), updatedAt: new Date().toISOString() });
    const tenantClause = tenantId
      ? (tenantId === 'local'
          ? " AND (json_extract(payload, '$.metadata.tenantId') = ? OR json_extract(payload, '$.metadata.tenantId') IS NULL)"
          : " AND json_extract(payload, '$.metadata.tenantId') = ?")
      : '';
    const params = [JSON.stringify(updated), updated.updatedAt, executionId];
    if (tenantId) params.push(tenantId);
    params.push(...TERMINAL_EXECUTION_STATUSES, patch.status || '');
    const result = this.db.run(
      'UPDATE executions SET payload = ?, updated_at = ? WHERE execution_id = ?' + tenantClause +
      " AND COALESCE(json_extract(payload, '$.status'), 'created') NOT IN (?, ?, ?, 'needs_review')" +
      " AND NOT (COALESCE(json_extract(payload, '$.cancellationRequested'), 0) = 1 AND ? IN ('completed', 'failed'))",
      params
    );
    if (result.changes === 1) return updated;

    // A competing writer may have committed a terminal state after our read.
    const latest = this.findById(executionId, { tenantId });
    if (!latest) return null;
    if (TERMINAL_EXECUTION_STATUSES.includes(latest.status)) {
      const requested = this.normalize({ ...latest, ...patch, id: latest.id, executionId: latest.executionId });
      if (requested.status === latest.status &&
          isDeepStrictEqual(terminalOutcome(latest), terminalOutcome(requested))) return latest;
      throw terminalConflict(latest.status, requested.status);
    }
    if (latest.cancellationRequested && ['completed', 'failed'].includes(patch.status)) return latest;
    return null;
  }

  deleteById(executionId, { tenantId = null } = {}) {
    const before = this.findById(executionId, { tenantId });
    if (!before) return false;
    this.db.run('DELETE FROM executions WHERE execution_id = ?', [executionId]);
    return true;
  }

  count() {
    return this.db.query('SELECT COUNT(*) AS count FROM executions;')[0].count;
  }
}

class SqliteEventRepository {
  constructor(db, onIdentityConflict = null, executionRepository) {
    this.db = db;
    this.onIdentityConflict = onIdentityConflict;
    this.executionRepository = executionRepository;
  }
  normalize(event, tenantId = null) {
    const effectiveTenant = event?.data?.tenantId || tenantId || 'local';
    if (tenantId && effectiveTenant !== tenantId) {
      throw Object.assign(new Error('Event tenant mismatch'), { code: 'EVENT_TENANT_MISMATCH' });
    }
    return {
      id: event.id || crypto.randomUUID(),
      type: event.type,
      executionId: event.executionId || null,
      goalId: event.goalId || null,
      aggregateId: event.aggregateId || event.workflowId || null,
      sequence: event.sequence == null ? null : Number(event.sequence),
      timestamp: event.timestamp || new Date().toISOString(),
      data: { ...(event.data && typeof event.data === 'object' ? event.data : {}), tenantId: effectiveTenant }
    };
  }
  append(event, { tenantId = null } = {}) {
    const normalized = this.normalize(event, tenantId);
    this.db.run(
      'INSERT OR IGNORE INTO events(event_id,tenant_id,execution_id,goal_id,aggregate_id,sequence,type,timestamp,payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [normalized.id, normalized.data.tenantId, normalized.executionId, normalized.goalId, normalized.aggregateId, normalized.sequence, normalized.type, normalized.timestamp, JSON.stringify(normalized)]
    );
    const row = this.db.query('SELECT tenant_id,payload FROM events WHERE event_id=? LIMIT 1', [normalized.id])[0];
    if (!row || row.tenant_id !== normalized.data.tenantId) {
      throw Object.assign(new Error('Event identity belongs to another tenant'), { code: 'EVENT_TENANT_MISMATCH' });
    }
    return JSON.parse(row.payload);
  }
  appendMany(events, { tenantId = null, withinTransaction = false } = {}) {
    const unique = [];
    const statements = [];
    const seen = new Map();
    for (const event of events || []) {
      const normalized = this.normalize(event, tenantId);
      const duplicate = seen.get(normalized.id);
      if (duplicate) {
        if (!isDeepStrictEqual(duplicate, normalized)) {
          throw Object.assign(new Error('Event identity conflict in batch'), { code: 'EVENT_ID_CONFLICT' });
        }
        continue;
      }
      seen.set(normalized.id, normalized);
      const existing = this.db.query('SELECT tenant_id,payload FROM events WHERE event_id=? LIMIT 1', [normalized.id])[0];
      if (existing) {
        if (existing.tenant_id !== normalized.data.tenantId) {
          throw Object.assign(new Error('Event identity belongs to another tenant'), { code: 'EVENT_TENANT_MISMATCH' });
        }
        // Legacy rows may predate aggregateId/sequence and explicit tenant metadata.
        // Preserve their idempotent replay behavior while still enforcing tenant isolation.
        continue;
      }
      unique.push(normalized);
      statements.push({
        sql: 'INSERT INTO events(event_id,tenant_id,execution_id,goal_id,aggregate_id,sequence,type,timestamp,payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        params: [normalized.id, normalized.data.tenantId, normalized.executionId, normalized.goalId, normalized.aggregateId, normalized.sequence, normalized.type, normalized.timestamp, JSON.stringify(normalized)]
      });
    }
    if (withinTransaction) {
      for (const statement of statements) this.db.run(statement.sql, statement.params);
    } else if (statements.length) {
      this.db.transaction(statements);
    }
    return unique;
  }
  appendMissionEvent(event, { tenantId = null, workerPrincipal = null } = {}) {
    if (workerPrincipal) {
      throw Object.assign(new Error('SQLite persistence cannot verify worker sessions and lease fencing for mission-event writes'), {
        code: 'WORKER_DURABLE_FENCING_UNSUPPORTED', status: 503
      });
    }
    if (!event?.aggregateId) throw new TypeError('aggregateId is required');
    const compareTimestamp = typeof event.timestamp === 'string' && event.timestamp.length > 0;
    const normalized = this.normalize(event, tenantId);
    const existing = this.db.query('SELECT tenant_id,aggregate_id,payload FROM events WHERE event_id=? LIMIT 1', [normalized.id])[0];
    if (existing) {
      const prior = JSON.parse(existing.payload);
      if (existing.tenant_id !== normalized.data.tenantId || existing.aggregate_id !== normalized.aggregateId ||
          prior.type !== normalized.type || prior.executionId !== normalized.executionId ||
          prior.goalId !== normalized.goalId || (compareTimestamp && prior.timestamp !== normalized.timestamp) ||
          !isDeepStrictEqual(prior.data || {}, normalized.data || {})) {
        throw Object.assign(new Error('Mission event identity conflict'), { code: 'MISSION_EVENT_ID_CONFLICT' });
      }
      return prior;
    }
    this.db.run(
      `INSERT INTO events(event_id,tenant_id,execution_id,goal_id,aggregate_id,sequence,type,timestamp,payload)
       SELECT ?,?,?,?,?,COALESCE(MAX(sequence),0)+1,?,?,json_set(?, '$.sequence', COALESCE(MAX(sequence),0)+1)
       FROM events WHERE tenant_id=? AND aggregate_id=?
       ON CONFLICT(event_id) DO NOTHING`,
      [normalized.id, normalized.data.tenantId, normalized.executionId, normalized.goalId,
        normalized.aggregateId, normalized.type, normalized.timestamp, JSON.stringify(normalized),
        normalized.data.tenantId, normalized.aggregateId]
    );
    const row = this.db.query('SELECT tenant_id,aggregate_id,payload FROM events WHERE event_id=? LIMIT 1', [normalized.id])[0];
    const persisted = row ? JSON.parse(row.payload) : null;
    if (!row || row.tenant_id !== normalized.data.tenantId || row.aggregate_id !== normalized.aggregateId ||
        persisted.type !== normalized.type || persisted.executionId !== normalized.executionId ||
        persisted.goalId !== normalized.goalId || (compareTimestamp && persisted.timestamp !== normalized.timestamp) ||
        !isDeepStrictEqual(persisted.data || {}, normalized.data || {})) {
      throw Object.assign(new Error('Mission event identity conflict'), { code: 'MISSION_EVENT_ID_CONFLICT' });
    }
    return persisted;
  }
  findAll({ tenantId = null } = {}) {
    const rows = tenantId
      ? this.db.query('SELECT payload FROM events WHERE tenant_id=? ORDER BY timestamp ASC,event_id ASC', [tenantId])
      : this.db.query('SELECT payload FROM events ORDER BY timestamp ASC,event_id ASC');
    return rows.map(row => JSON.parse(row.payload));
  }
  findByExecutionId(id, { tenantId = null, limit = null, persistencePrincipal = null } = {}) {
    const principal = persistencePrincipal ? assertPrincipalTenant(persistencePrincipal, tenantId) : null;
    const effectiveTenant = principal?.tenantId ?? tenantId;
    let where = ' WHERE execution_id = ?';
    const params = [id];
    if (effectiveTenant) { where += ' AND tenant_id = ?'; params.push(effectiveTenant); }
    if (principal) {
      // One read snapshot binds the event rows to their execution; a caller's
      // event identity alone cannot authorize access to its execution.
      const rows = this.db.query(
        'SELECT e.payload AS event_payload, x.payload AS execution_payload FROM executions x ' +
        'LEFT JOIN events e ON e.execution_id = x.execution_id AND e.tenant_id = ? ' +
        'WHERE x.execution_id = ? ORDER BY e.timestamp ASC,e.event_id ASC',
        [effectiveTenant, id]
      );
      if (!rows.length || !this.executionRepository?.matchesReadScope(JSON.parse(rows[0].execution_payload), principal)) {
        throw Object.assign(new Error('Execution not found'), { code: 'EXECUTION_NOT_FOUND' });
      }
      const events = rows.filter(row => row.event_payload !== null)
        .map(row => JSON.parse(row.event_payload))
        .filter(event => (!event.data?.tenantId || event.data.tenantId === effectiveTenant) &&
          assertRecordBelongsToPrincipal(event, principal, {
            paths: [['data', 'userId'], ['userId'], ['data', 'metadata', 'userId']],
            skipConflictingIdentity: true, recordType: 'event', onIdentityConflict: this.onIdentityConflict
          }));
      return Number.isInteger(limit) && limit > 0 ? events.slice(-Math.min(limit, 200)) : events;
    }
    if (Number.isInteger(limit) && limit > 0) {
      const boundedLimit = Math.min(limit, 200);
      return this.db.query('SELECT payload FROM events' + where + ' ORDER BY timestamp DESC,event_id DESC LIMIT ?', [...params, boundedLimit])
        .map(row => JSON.parse(row.payload)).reverse();
    }
    return this.db.query('SELECT payload FROM events' + where + ' ORDER BY timestamp ASC,event_id ASC', params)
      .map(row => JSON.parse(row.payload));
  }
  findByAggregateId(id, { tenantId = null } = {}) {
    if (!id) return [];
    const rows = tenantId
      ? this.db.query('SELECT payload FROM events WHERE tenant_id=? AND aggregate_id=? ORDER BY sequence ASC', [tenantId, id])
      : this.db.query('SELECT payload FROM events WHERE aggregate_id=? ORDER BY tenant_id ASC,sequence ASC', [id]);
    return rows.map(row => JSON.parse(row.payload));
  }
  findByGoalId(id, { tenantId = null } = {}) { return this.findAll({ tenantId }).filter(item => item.goalId === id); }
  findByType(type, { tenantId = null } = {}) { return this.findAll().filter(item => item.type === type && (!tenantId || item.data?.tenantId === tenantId)); }
  count({ tenantId = null } = {}) {
    return tenantId
      ? this.db.query('SELECT COUNT(*) AS count FROM events WHERE tenant_id=?', [tenantId])[0].count
      : this.db.query('SELECT COUNT(*) AS count FROM events;')[0].count;
  }
  clear() { this.db.run('DELETE FROM events;'); }
}
class SqliteIdempotencyRepository {
  constructor(db) { this.db = db; }
  buildKey({ executionId, step, tool, planRevision = 1, operationId = null } = {}) {
    if (!executionId) throw new TypeError('executionId is required');
    if (step === undefined || step === null) throw new TypeError('step is required');
    if (!tool) throw new TypeError('tool is required');
    return operationId || `${executionId}:plan-${planRevision}:step-${step}:${tool}`;
  }
  findByKey(key, { tenantId = null } = {}) {
    const rows = this.db.query('SELECT payload FROM idempotency WHERE key = ? LIMIT 1', [key]);
    if (!rows.length) return null;
    const item = JSON.parse(rows[0].payload);
    return tenantId && item.tenantId !== tenantId && !(tenantId === 'local' && !item.tenantId) ? null : item;
  }
  find(args) { return this.findByKey(this.buildKey(args), { tenantId: args?.tenantId || null }); }
  begin(args) {
    const key = this.buildKey(args);
    const raw = this.db.query('SELECT payload FROM idempotency WHERE key = ? LIMIT 1', [key]);
    if (raw.length) {
      const existingRecord = JSON.parse(raw[0].payload);
      if (args?.tenantId && existingRecord.tenantId !== args.tenantId && !(args.tenantId === 'local' && !existingRecord.tenantId)) throw new Error('Idempotency tenant mismatch');
      return { created: false, key, record: existingRecord };
    }
    const existing = this.findByKey(key, { tenantId: args?.tenantId || null });
    if (existing) return { created: false, key, record: existing };
    const record = {
      id: crypto.randomUUID(),
      key,
      executionId: args.executionId,
      step: args.step,
      tool: args.tool,
      planRevision: args.planRevision || 1,
      operationId: args.operationId || null,
      tenantId: args.tenantId || null,
      status: 'running',
      result: null,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null
    };
    const inserted = this.db.run("INSERT OR IGNORE INTO idempotency(key,payload,status,updated_at) VALUES (?, ?, 'running', ?)", [key, JSON.stringify(record), record.startedAt]);
    const actual = this.findByKey(key, { tenantId: args?.tenantId || null });
    if (Number(inserted.changes) !== 1) {
      return { created: false, key, record: actual };
    }
    return { created: true, key, record: actual };
  }
  transitionTerminal(key, status, value, { tenantId = null, expected = null } = {}) {
    const record = this.findByKey(key, { tenantId });
    if (!record) return null;
    assertExpected(record, expected);
    if (record.status !== 'running') return record;

    const completedAt = new Date().toISOString();
    const next = {
      ...record,
      status,
      ...(status === 'completed' ? { result: value ?? null } : {
        error: { code: value?.code || 'EXECUTION_FAILED', message: value?.message || String(value || '') }
      }),
      completedAt
    };
    let tenantClause = '';
    const params = [JSON.stringify(next), status, completedAt, key];
    if (tenantId) {
      tenantClause = tenantId === 'local'
        ? " AND (json_extract(payload, '$.tenantId') = ? OR json_extract(payload, '$.tenantId') IS NULL)"
        : " AND json_extract(payload, '$.tenantId') = ?";
      params.push(tenantId);
    }
    // A single conditional UPDATE is the terminal compare-and-set. SQLite serializes
    // writers, and the status predicate prevents a late competing terminal writer
    // from replacing the first committed result.
    if (expected) {
      tenantClause += ' AND payload = ?';
      params.push(JSON.stringify(expected));
    }
    const updated = this.db.run(
      "UPDATE idempotency SET payload = ?, status = ?, updated_at = ? WHERE key = ? AND status = 'running'" + tenantClause,
      params
    );
    if (expected) requireMatch(Number(updated.changes) === 1);
    return this.findByKey(key, { tenantId });
  }
  complete(key, result, options = {}) {
    return this.transitionTerminal(key, 'completed', result, options);
  }
  fail(key, error, options = {}) {
    return this.transitionTerminal(key, 'failed', error, options);
  }
  delete(key, { tenantId = null } = {}) { const found=this.findByKey(key, { tenantId }); if(!found)return false; this.db.run('DELETE FROM idempotency WHERE key = ?', [key]); return true; }
  clear() { this.db.run('DELETE FROM idempotency;'); }
  count() { return this.db.query('SELECT COUNT(*) AS count FROM idempotency;')[0].count; }
}

class SqliteCheckpointRepository {
  constructor(db) { this.db = db; }
  digest(snapshot) { return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'); }
  save(snapshot, options = {}) {
    if (!options.withinTransaction) {
      return this.db.transaction(() => this.#save(snapshot, options));
    }
    return this.#save(snapshot, options);
  }
  #save(snapshot, { reason = 'step_completed', tenantId = null, persistencePrincipal = null }) {
    if (!snapshot?.executionId) throw new TypeError('snapshot.executionId is required');
    const tenant = snapshot.tenantId ?? snapshot.metadata?.tenantId ?? 'local';
    if ((tenantId && tenant !== tenantId) || (snapshot.metadata?.tenantId && snapshot.metadata.tenantId !== tenant)) {
      throw new Error('Checkpoint tenant mismatch');
    }
    if (persistencePrincipal) {
      assertRecordBelongsToPrincipal(snapshot, assertPrincipalTenant(persistencePrincipal, tenant), { forWrite: true });
    }
    const existing = this.db.query('SELECT snapshot, snapshot_sha256 FROM checkpoints WHERE execution_id = ?', [snapshot.executionId])[0];
    const current = existing ? JSON.parse(existing.snapshot) : null;
    if (existing && (!current || current.executionId !== snapshot.executionId || existing.snapshot_sha256 !== this.digest(current))) {
      throw Object.assign(new Error('Checkpoint integrity verification failed'), { code: 'CHECKPOINT_INTEGRITY_FAILED' });
    }
    require('../project-review-v2').guard(current, snapshot);
    if (current) {
      if ((current.tenantId ?? current.metadata?.tenantId ?? 'local') !== tenant) throw new Error('Checkpoint tenant collision');
      if (resolveRecordUserId(current) !== resolveRecordUserId(snapshot)) throw new Error('Checkpoint user collision');
    }
    const checkpointId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const normalizedSnapshot = JSON.parse(JSON.stringify(snapshot));
    const snapshotSha256 = this.digest(normalizedSnapshot);

    // Sequence allocation and replacement happen under one SQLite write transaction.
    // This prevents concurrent writers from allocating the same checkpoint sequence.
    const statement = {
      sql: `INSERT INTO checkpoints(execution_id,sequence,checkpoint_id,reason,created_at,snapshot,snapshot_sha256)
       SELECT ?, COALESCE((SELECT MAX(sequence) FROM checkpoints WHERE execution_id = ?), 0) + 1, ?, ?, ?, ?, ?
       ON CONFLICT(execution_id) DO UPDATE SET
         sequence=excluded.sequence,
         checkpoint_id=excluded.checkpoint_id,
         reason=excluded.reason,
         created_at=excluded.created_at,
         snapshot=excluded.snapshot,
         snapshot_sha256=excluded.snapshot_sha256
         WHERE COALESCE(json_extract(checkpoints.snapshot, '$.status'), '') <> 'needs_review'`,
      params: [snapshot.executionId, snapshot.executionId, checkpointId, reason, createdAt, JSON.stringify(normalizedSnapshot), snapshotSha256]
    };
    if (this.db.run(statement.sql, statement.params).changes !== 1) {
      throw terminalConflict('needs_review', snapshot.status);
    }
    return this.findLatest(snapshot.executionId, { verify: false, tenantId });
  }
  acquireResumeLease(id, options) {
    return this.#changeLease(id, 'acquire', null, options);
  }
  renewResumeLease(id, token, options) {
    return this.#changeLease(id, 'renew', token, options);
  }
  releaseResumeLease(id, token, options) {
    return this.#changeLease(id, 'release', token, options);
  }

  #changeLease(id, action, token, { tenantId, persistencePrincipal, leaseDurationMs = 30000 } = {}) {
    const principal = assertUserPersistencePrincipal(assertPrincipalTenant(persistencePrincipal, tenantId));
    const release = action === 'release';
    const miss = release ? false : null;
    if (!id || (action !== 'acquire' && !token)) return miss;
    if (!release && (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0 ||
        leaseDurationMs > 8640000000000000 - Date.now())) throw new TypeError('Invalid lease duration');

    // BEGIN IMMEDIATE serializes the scoped read, expiry check and replacement
    // across connections. Checkpoint upserts preserve this separate column.
    return this.db.transaction(() => {
      const record = this.findLatest(id, { tenantId: principal.tenantId });
      if (!record) return miss;
      const { snapshot } = record;
      assertRecordBelongsToPrincipal(snapshot, principal, { forWrite: true });
      if (!release && (snapshot.status === 'needs_review' || snapshot.reviewVersion !== undefined)) return miss;
      const current = this.#lease(id);
      const now = Date.now();
      if (action === 'acquire') {
        if (current && current.expiresAtMs > now) {
          throw Object.assign(new Error('Execution resume lease is already held'),
            { code: 'CHECKPOINT_RESUME_LEASE_HELD' });
        }
      } else if (!current || current.leaseId !== token || current.expiresAtMs <= now) return miss;
      const stamp = new Date(now).toISOString();
      const next = release ? null : {
        ...(action === 'acquire' ? { leaseId: crypto.randomUUID(), acquiredAt: stamp } :
          { ...current, renewedAt: stamp }),
        expiresAtMs: now + leaseDurationMs,
        expiresAt: new Date(now + leaseDurationMs).toISOString()
      };
      const changed = this.db.run('UPDATE checkpoints SET resume_lease = ? WHERE execution_id = ?',
        [release ? null : JSON.stringify(next), id]);
      if (changed.changes !== 1) throw new Error('Checkpoint lease update failed');
      return release || next;
    });
  }

  #lease(id) {
    const raw = this.db.query('SELECT resume_lease FROM checkpoints WHERE execution_id = ?', [id])[0].resume_lease;
    return this.#parseLease(raw);
  }
  #parseLease(raw) {
    if (raw === null) return null;
    const lease = JSON.parse(raw);
    if (!Number.isSafeInteger(lease?.expiresAtMs) || typeof lease.leaseId !== 'string' || !lease.leaseId ||
        new Date(lease.expiresAtMs).toISOString() !== lease.expiresAt) {
      throw Object.assign(new Error('Invalid checkpoint lease'), { code: 'CHECKPOINT_INTEGRITY_FAILED' });
    }
    return lease;
  }
  findLatest(executionId, { verify = true, tenantId = null, persistencePrincipal = null } = {}) {
    const principal = persistencePrincipal ? assertPrincipalTenant(persistencePrincipal, tenantId) : null;
    tenantId ??= principal?.tenantId;
    const rows = this.db.query('SELECT * FROM checkpoints WHERE execution_id = ? LIMIT 1', [executionId]);
    if (!rows.length) return null;
    const row=rows[0], snapshot=JSON.parse(row.snapshot);
    if (snapshot.executionId !== executionId || (snapshot.tenantId && snapshot.metadata?.tenantId &&
        snapshot.tenantId !== snapshot.metadata.tenantId)) return null;
    if (principal && !assertRecordBelongsToPrincipal(snapshot, principal)) return null;
    if (tenantId && snapshot.tenantId && snapshot.tenantId !== tenantId) return null;
    if (tenantId && !snapshot.tenantId && snapshot.metadata?.tenantId && snapshot.metadata.tenantId !== tenantId) return null;
    if (tenantId && !snapshot.tenantId && !snapshot.metadata?.tenantId && tenantId !== 'local') return null;
    if (verify && row.snapshot_sha256 !== this.digest(snapshot)) {
      const error=new Error(`Checkpoint integrity verification failed: ${executionId}`); error.code='CHECKPOINT_INTEGRITY_FAILED'; throw error;
    }
    const lease = principal && row.resume_lease !== null ? this.#parseLease(row.resume_lease) : null;
    return { ...(lease ? { resumeLease: lease } : {}), checkpointId:row.checkpoint_id, executionId:row.execution_id, sequence:Number(row.sequence), reason:row.reason, createdAt:row.created_at, snapshot, snapshotSha256:row.snapshot_sha256 };
  }
  delete(executionId, { tenantId = null } = {}) { const found=this.findLatest(executionId,{verify:false, tenantId}); if(!found)return false; this.db.run('DELETE FROM checkpoints WHERE execution_id = ?', [executionId]); return true; }
  clear() { this.db.run('DELETE FROM checkpoints;'); }
  count() { return this.db.query('SELECT COUNT(*) AS count FROM checkpoints;')[0].count; }
}

class SqliteApprovalRepository {
  constructor(db) { this.db = db; }

  mapRow(r) {
    const metadata = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {});
    return {
      approvalId: r.approval_id,
      executionId: r.execution_id,
      step: Number(r.step),
      planRevision: Number(r.plan_revision),
      tool: r.tool,
      capability: r.capability,
      scope: typeof r.scope === 'string' ? JSON.parse(r.scope) : (r.scope || {}),
      issuedAt: r.issued_at,
      expiresAt: r.expires_at,
      used: Boolean(r.used),
      usedAt: r.used_at || undefined,
      metadata,
      decision: metadata?.decision || null,
      tenantId: metadata?.tenantId || null
    };
  }
  findByExecution({ executionId, step = null, tool = null, planRevision = null, tenantId = null } = {}) {
    if (!executionId) return [];
    return this.db.query('SELECT * FROM approvals WHERE execution_id = ? ORDER BY issued_at DESC', [String(executionId)])
      .map(row => this.mapRow(row))
      .filter(record => !tenantId || record.tenantId === tenantId)
      .filter(record => step === null || Number(record.step) === Number(step))
      .filter(record => tool === null || record.tool === tool)
      .filter(record => planRevision === null || Number(record.planRevision || 1) === Number(planRevision));
  }
  findPending({ tenantId = null, limit = 100, now = Date.now() } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 100;
    const nowIso = new Date(now).toISOString();
    let where = ' WHERE used = 0 AND expires_at > ?';
    const params = [nowIso];
    if (tenantId) {
      where += tenantId === 'local'
        ? " AND (json_extract(metadata, '$.tenantId') = ? OR json_extract(metadata, '$.tenantId') IS NULL)"
        : " AND json_extract(metadata, '$.tenantId') = ?";
      params.push(tenantId);
    }
    params.push(boundedLimit);
    return this.db.query('SELECT * FROM approvals' + where + ' ORDER BY issued_at ASC, approval_id ASC LIMIT ?', params)
      .map(row => this.mapRow(row))
      .filter(record => !record.used && !record.decision && (!record.expiresAt || now < Date.parse(record.expiresAt)));
  }  save(approval, { tenantId = null } = {}) {
    if (tenantId && approval.tenantId !== tenantId && approval.metadata?.tenantId !== tenantId) throw new Error('Approval tenant mismatch');
    this.db.run('INSERT INTO approvals(approval_id,execution_id,step,plan_revision,tool,capability,scope,issued_at,expires_at,used,used_at,metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [approval.approvalId, approval.executionId, approval.step, approval.planRevision, approval.tool, approval.capability, JSON.stringify(approval.scope ?? {}), approval.issuedAt, approval.expiresAt, approval.used ? 1 : 0, approval.usedAt || null, JSON.stringify(approval.metadata ?? {})]);
    return { ...approval };
  }
  findById(approvalId, { tenantId = null } = {}) {
    const rows=this.db.query('SELECT * FROM approvals WHERE approval_id = ? LIMIT 1', [approvalId]);
    if(!rows.length)return null;
    const record = this.mapRow(rows[0]);
    if (tenantId && record.tenantId !== tenantId) return null;
    return record;
  }
  consume(approvalId, usedAt, tenantId = null) {
    const current = this.findById(approvalId, { tenantId });
    if (!current) return false;
    const result = this.db.run('UPDATE approvals SET used = 1, used_at = ? WHERE approval_id = ? AND used = 0', [usedAt, approvalId]);
    return Number(result.changes) === 1;
  }
  async recordDecision(approvalId, decision, tenantId = null, now = () => Date.now()) {
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      throw Object.assign(new TypeError('approvalId is required'), { code: 'APPROVAL_ID_REQUIRED' });
    }
    if (!decision || !['approved', 'rejected'].includes(decision.status) ||
        typeof decision.actorId !== 'string' || !decision.actorId.trim() ||
        typeof decision.decidedAt !== 'string' || !Number.isFinite(Date.parse(decision.decidedAt))) {
      throw Object.assign(new TypeError('Invalid approval decision'), { code: 'APPROVAL_DECISION_INVALID' });
    }
    const nowMs = typeof now === 'function' ? now() : now;
    if (!Number.isFinite(nowMs)) throw Object.assign(new Error('Invalid decision clock'), { code: 'APPROVAL_EXPIRED' });
    const nowIso = new Date(nowMs).toISOString();
    const current = this.findById(approvalId, { tenantId });
    if (!current) throw Object.assign(new Error('Approval not found'), { code: 'APPROVAL_NOT_FOUND' });
    if (current.decision) {
      if (current.decision.status === decision.status && current.decision.actorId === decision.actorId) return current;
      throw Object.assign(new Error('Approval decision is immutable'), { code: 'APPROVAL_DECISION_CONFLICT' });
    }
    if (current.used) throw Object.assign(new Error('Approval already consumed'), { code: 'APPROVAL_ALREADY_USED' });
    const expiry = Date.parse(current.expiresAt);
    if (!Number.isFinite(expiry) || nowMs >= expiry) throw Object.assign(new Error('Approval expired'), { code: 'APPROVAL_EXPIRED' });
    let tenantClause = '';
    const params = [JSON.stringify(decision), approvalId, nowIso];
    if (tenantId) {
      tenantClause = tenantId === 'local'
        ? " AND (json_extract(metadata, '$.tenantId') = ? OR json_extract(metadata, '$.tenantId') IS NULL)"
        : " AND json_extract(metadata, '$.tenantId') = ?";
      params.push(tenantId);
    }
    const result = this.db.run(
      "UPDATE approvals SET metadata = json_set(COALESCE(metadata, '{}'), '$.decision', json(?)) WHERE approval_id = ? AND used = 0 AND expires_at > ? AND json_type(metadata, '$.decision') IS NULL" + tenantClause,
      params
    );
    if (Number(result.changes) === 1) return this.findById(approvalId, { tenantId });
    const latest = this.findById(approvalId, { tenantId });
    if (latest?.decision?.status === decision.status && latest?.decision?.actorId === decision.actorId) return latest;
    if (latest?.decision) throw Object.assign(new Error('Approval decision is immutable'), { code: 'APPROVAL_DECISION_CONFLICT' });
    if (latest?.used) throw Object.assign(new Error('Approval already consumed'), { code: 'APPROVAL_ALREADY_USED' });
    throw Object.assign(new Error('Approval expired or could not be recorded'), { code: 'APPROVAL_EXPIRED' });
  }

  count() { return this.db.query('SELECT COUNT(*) AS count FROM approvals;')[0].count; }
}

class SqlitePersistence {
  constructor({ filePath, onIdentityConflict } = {}) {
    this.db = new SqliteDatabase(filePath);
    try {
      this.memoryTransactionCoordinator = new SqliteMemoryTransactionCoordinator(this.db);
      this.memory = new SqliteMemoryRepository(this.db);
      this.memoryAudit = new SqliteMemoryAuditRepository(this.db, this.memoryTransactionCoordinator);
      this.executions = new SqliteExecutionRepository(this.db, onIdentityConflict);
      this.events = new SqliteEventRepository(this.db, onIdentityConflict, this.executions);
      this.idempotency = new SqliteIdempotencyRepository(this.db);
      this.checkpoints = new SqliteCheckpointRepository(this.db);
      this.approvals = new SqliteApprovalRepository(this.db);
      this.workflows = new SqliteWorkflowRepository(this.db);
      this.workflowLeases = new SqliteWorkflowLeaseRepository(this.db);
    } catch (error) {
      try { this.db.close(); }
      catch (closeError) {
        if (!error.cause) error.cause = closeError;
        else error.closeError = closeError;
      }
      throw error;
    }
  }

  commitExecutionAggregate({ execution, executionMode = 'update', events = [], checkpoint, options = {} } = {}) {
    if (!execution || !checkpoint || !Array.isArray(events)) {
      throw new TypeError('execution, events, and checkpoint are required for aggregate commit');
    }

    let executionResult;
    let eventsResult;
    let checkpointResult;
    this.db.transaction(() => {
      if (options.projectDecision) checkLocalDecision(this, execution, options);
      executionResult = executionMode === 'insert'
        ? this.executions.insert(execution, options)
        : this.executions.update(execution.executionId, execution, options);
      if (!executionResult) {
        throw Object.assign(new Error('Execution aggregate target does not exist'), {
          code: 'EXECUTION_NOT_FOUND'
        });
      }
      eventsResult = this.events.appendMany(events, {
        ...options,
        withinTransaction: true
      });
      checkpointResult = this.checkpoints.save(checkpoint, {
        ...options,
        withinTransaction: true
      });
      if (options.projectDecision) {
        validateCheckpoint({ snapshot: executionResult, events: eventsResult, checkpoint: checkpointResult },
          execution, options.projectDecision, options.projectTerminal);
      }
    });

    return {
      snapshot: executionResult,
      events: eventsResult,
      checkpoint: checkpointResult
    };
  }

  commitApprovalStepStart(snapshot, options) {
    const principal = assertStepStartPrincipal(snapshot, options);
    const { tenantId, approvalConsumption } = options;
    return this.db.transaction(() => {
      const execution = this.executions.findById(snapshot.executionId, { tenantId });
      if (!execution) throw Object.assign(new Error('Execution not found'), { code: 'EXECUTION_NOT_FOUND' });
      assertRecordBelongsToPrincipal(execution, principal, { forWrite: true });
      const approval = this.approvals.findById(approvalConsumption.approvalId, { tenantId });
      const usedAt = assertConsumableStepApproval(approval, snapshot, tenantId, approvalConsumption);
      if (!this.approvals.consume(approval.approvalId, usedAt, tenantId)) {
        throw Object.assign(new Error('Approval could not be consumed'), { code: 'APPROVAL_CONSUME_FAILED' });
      }
      return this.checkpoints.save(snapshot, { ...options, withinTransaction: true });
    });
  }

  health() {
    return { adapter: 'sqlite', repositories: { memory: true, memoryAudit: true, executions: true, events: true, idempotency: true, checkpoints: true, approvals: true, workflows: true, workflowLeases: true } };
  }

  close() {
    this.db.close();
  }
}

module.exports = SqlitePersistence;
