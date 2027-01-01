const {
  crypto,
  isDeepStrictEqual,
  assertPersistencePrincipal,
  assertWorkerPersistencePrincipal,
  tenantOrLocal,
  resolveTenantId,
  assertTenant,
  withPersistencePrincipal,
  executionCallerReadPredicate,
  eventCallerReadPredicate,
} = require('./postgres-repository-shared');

class PostgresEventRepository {
  constructor(db) { this.db = db; }

  normalize(event, tenantId) {
    const effectiveTenant = tenantOrLocal(event.data?.tenantId || tenantId);
    assertTenant(effectiveTenant, tenantId, 'Event');
    return {
      id: event.id || crypto.randomUUID(),
      type: event.type,
      executionId: event.executionId || null,
      goalId: event.goalId || null,
      aggregateId: event.aggregateId || event.workflowId || null,
      sequence: event.sequence == null ? null : Number(event.sequence),
      timestamp: event.timestamp || new Date().toISOString(),
      data: { ...(event.data || {}), tenantId: effectiveTenant }
    };
  }

  async append(event, { tenantId = null, persistencePrincipal = null } = {}) {
    const inserted = await this.appendMany([event], { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
    return inserted[0] || this.normalize(event, tenantId);
  }

  async appendMany(events, { tenantId = null, persistencePrincipal = null } = {}) {
    const inserted = [];
    const effectiveTenant = tenantOrLocal(tenantId);
    const persist = async client => {
      for (const event of events || []) {
        const normalized = this.normalize(event, effectiveTenant);
        if (persistencePrincipal) {
          if (!normalized.executionId) {
            throw Object.assign(new Error('Owner-scoped events require an execution ID'), {
              code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
            });
          }
          const ownerExecution = await client.query(
            "SELECT 1 FROM executions WHERE execution_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3 LIMIT 1",
            [normalized.executionId, effectiveTenant, persistencePrincipal.ownerId]
          );
          if (!ownerExecution.rows.length) {
            throw Object.assign(new Error('Event execution is not owned by the persistence principal'), {
              code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
            });
          }
        }
        const result = await client.query(
          `INSERT INTO events(event_id,tenant_id,execution_id,goal_id,type,timestamp,payload)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(event_id) DO NOTHING`,
          [normalized.id, normalized.data.tenantId, normalized.executionId, normalized.goalId, normalized.type, normalized.timestamp, normalized]
        );
        if (result.rowCount === 1) inserted.push(normalized);
        else {
          const existing = await client.query(
            'SELECT tenant_id,payload FROM events WHERE event_id=$1 LIMIT 1',
            [normalized.id]
          );
          const prior = existing.rows[0]?.payload;
          if (!prior || existing.rows[0].tenant_id !== normalized.data.tenantId ||
              prior.type !== normalized.type || prior.executionId !== normalized.executionId ||
              prior.goalId !== normalized.goalId || (event.timestamp && prior.timestamp !== normalized.timestamp) ||
              !isDeepStrictEqual(prior.data || {}, normalized.data || {})) {
            throw Object.assign(new Error('Event identity conflict'), { code: 'EVENT_ID_CONFLICT' });
          }
        }
      }
    };
    if (persistencePrincipal) {
      await withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Event principal', persist);
    } else {
      await this.db.transaction(persist);
    }
    return inserted;
  }

  async appendMissionEvent(event, { tenantId = null, workerPrincipal = null, persistencePrincipal = null, transactionClient = null } = {}) {
    if (!event?.aggregateId) throw new TypeError('aggregateId is required');
    if (workerPrincipal && persistencePrincipal) {
      throw Object.assign(new Error('Mission event writes must use either worker lease authority or owner authority, not both'), {
        code: 'MISSION_EVENT_AUTHORITY_AMBIGUOUS'
      });
    }
    const effectiveTenant = tenantOrLocal(tenantId || persistencePrincipal?.tenantId);
    const owner = persistencePrincipal ? assertPersistencePrincipal(persistencePrincipal) : null;
    if (owner && owner.tenantId !== effectiveTenant) {
      throw Object.assign(new Error('Mission event tenant does not match the owner principal'), {
        code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
      });
    }
    const compareTimestamp = typeof event.timestamp === 'string' && event.timestamp.length > 0;
    const normalized = this.normalize(event, effectiveTenant);
    const persist = async client => {
      if (owner) {
        const ownedWorkflow = await client.query(
          "SELECT 1 FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3 FOR UPDATE",
          [normalized.aggregateId, effectiveTenant, owner.ownerId]
        );
        if (!ownedWorkflow.rowCount) {
          throw Object.assign(new Error('Workflow not found for the authenticated owner'), {
            code: 'WORKFLOW_NOT_FOUND'
          });
        }
        const activeClaim = await client.query(
          'SELECT 1 FROM workflow_dispatch_claims WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at>NOW() LIMIT 1',
          [normalized.aggregateId, effectiveTenant]
        );
        if (activeClaim.rowCount) {
          throw Object.assign(new Error('Mission event append rejected while a worker dispatch claim is active'), {
            code: 'WORKFLOW_DISPATCH_CLAIM_HELD'
          });
        }
        const activeLease = await client.query(
          'SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at>NOW() LIMIT 1',
          [normalized.aggregateId, effectiveTenant]
        );
        if (activeLease.rowCount) {
          throw Object.assign(new Error('Mission event append rejected while a worker lease is active'), {
            code: 'WORKFLOW_LEASE_HELD'
          });
        }
      }
      if (workerPrincipal) {
        const principal = assertWorkerPersistencePrincipal(workerPrincipal, { requireLease: true });
        if (principal.tenantId !== normalized.data.tenantId ||
            principal.workflowId !== normalized.aggregateId) {
          throw Object.assign(new Error('Worker principal does not match mission event identity'), {
            code: 'WORKER_PERSISTENCE_PRINCIPAL_MISMATCH'
          });
        }
        const worker = await client.query(
          `SELECT 1 FROM worker_nodes
           WHERE tenant_id=$1 AND worker_id=$2 AND session_id=$3
             AND status='READY' AND expires_at > NOW()
           FOR UPDATE`,
          [principal.tenantId, principal.workerId, principal.sessionId]
        );
        if (worker.rowCount !== 1) {
          throw Object.assign(new Error('Worker session is no longer active'), { code: 'WORKER_SESSION_LOST' });
        }
        const lease = await client.query(
          `SELECT 1 FROM workflow_leases
           WHERE tenant_id=$1 AND workflow_id=$2 AND lease_id=$3
             AND worker_id=$4 AND worker_session_id=$5
             AND fencing_token=$6 AND expires_at > NOW()
           FOR UPDATE`,
          [principal.tenantId, principal.workflowId, principal.leaseId,
            principal.workerId, principal.sessionId, principal.fencingToken]
        );
        if (lease.rowCount !== 1) {
          throw Object.assign(new Error('Mission event rejected by durable worker fencing'), {
            code: 'WORKFLOW_FENCING_REJECTED'
          });
        }
      }
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [normalized.data.tenantId, normalized.aggregateId]
      );
      const existing = await client.query(
        'SELECT tenant_id,aggregate_id,payload FROM events WHERE event_id=$1 LIMIT 1',
        [normalized.id]
      );
      if (existing.rows.length) {
        const row = existing.rows[0];
        const prior = row.payload;
        if (row.tenant_id !== normalized.data.tenantId || row.aggregate_id !== normalized.aggregateId ||
            prior.type !== normalized.type || prior.executionId !== normalized.executionId ||
            prior.goalId !== normalized.goalId || (compareTimestamp && prior.timestamp !== normalized.timestamp) ||
            !isDeepStrictEqual(prior.data || {}, normalized.data || {})) {
          throw Object.assign(new Error('Mission event identity conflict'), { code: 'MISSION_EVENT_ID_CONFLICT' });
        }
        return prior;
      }
      const sequenceResult = await client.query(
        'SELECT COALESCE(MAX(sequence),0)::bigint + 1 AS next_sequence FROM events WHERE tenant_id=$1 AND aggregate_id=$2',
        [normalized.data.tenantId, normalized.aggregateId]
      );
      normalized.sequence = Number(sequenceResult.rows[0].next_sequence);
      const inserted = await client.query(
        `INSERT INTO events(event_id,tenant_id,execution_id,goal_id,aggregate_id,sequence,type,timestamp,payload)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT(event_id) DO NOTHING RETURNING payload`,
        [normalized.id, normalized.data.tenantId, normalized.executionId, normalized.goalId,
          normalized.aggregateId, normalized.sequence, normalized.type, normalized.timestamp, normalized]
      );
      if (inserted.rowCount === 1) return inserted.rows[0].payload;
      const raced = await client.query(
        'SELECT tenant_id,aggregate_id,payload FROM events WHERE event_id=$1 LIMIT 1',
        [normalized.id]
      );
      const prior = raced.rows[0]?.payload;
      if (!prior || raced.rows[0].tenant_id !== normalized.data.tenantId ||
          raced.rows[0].aggregate_id !== normalized.aggregateId || prior.type !== normalized.type ||
          prior.executionId !== normalized.executionId || prior.goalId !== normalized.goalId ||
          (compareTimestamp && prior.timestamp !== normalized.timestamp) ||
          !isDeepStrictEqual(prior.data || {}, normalized.data || {})) {
        throw Object.assign(new Error('Mission event identity conflict'), { code: 'MISSION_EVENT_ID_CONFLICT' });
      }
      return prior;
    };
    if (transactionClient) {
      if (workerPrincipal) throw Object.assign(new Error('Worker events cannot reuse an owner creation transaction'), { code: 'MISSION_EVENT_AUTHORITY_AMBIGUOUS' });
      return persist(transactionClient);
    }
    if (workerPrincipal) {
      return this.db.transactionWithWorkerPrincipal(workerPrincipal, persist, { requireLease: true });
    }
    if (owner) {
      return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Mission event principal', persist);
    }
    return this.db.transaction(persist);
  }

  async findByAggregateId(id, { tenantId = null } = {}) {
    if (!id) return [];
    const result = tenantId
      ? await this.db.query(
        'SELECT payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 ORDER BY sequence ASC',
        [tenantId, id]
      )
      : await this.db.query(
        'SELECT payload FROM events WHERE aggregate_id=$1 ORDER BY tenant_id ASC,sequence ASC',
        [id]
      );
    return result.rows.map(row => row.payload);
  }

  async findAll({ tenantId = null } = {}) {
    const result = tenantId
      ? await this.db.query('SELECT payload FROM events WHERE tenant_id=$1 ORDER BY timestamp ASC', [tenantId])
      : await this.db.query('SELECT payload FROM events ORDER BY timestamp ASC');
    return result.rows.map(row => row.payload);
  }

  async findByExecutionId(id, { tenantId = null, limit = null, persistencePrincipal = null } = {}) {
    const effectiveTenant = resolveTenantId(tenantId, persistencePrincipal);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Event principal', async client => {
      const boundedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : null;
      if (!persistencePrincipal) {
        if (boundedLimit) {
          const result = await client.query(
            effectiveTenant
              ? 'SELECT payload FROM (SELECT payload,timestamp,event_id FROM events WHERE tenant_id=$1 AND execution_id=$2 ORDER BY timestamp DESC,event_id DESC LIMIT $3) recent ORDER BY timestamp ASC,event_id ASC'
              : 'SELECT payload FROM (SELECT payload,timestamp,event_id FROM events WHERE execution_id=$1 ORDER BY timestamp DESC,event_id DESC LIMIT $2) recent ORDER BY timestamp ASC,event_id ASC',
            effectiveTenant ? [effectiveTenant, id, boundedLimit] : [id, boundedLimit]
          );
          return result.rows.map(row => row.payload);
        }
        const result = await client.query(
          effectiveTenant
            ? 'SELECT payload FROM events WHERE tenant_id=$1 AND execution_id=$2 ORDER BY timestamp ASC,event_id ASC'
            : 'SELECT payload FROM events WHERE execution_id=$1 ORDER BY timestamp ASC,event_id ASC',
          effectiveTenant ? [effectiveTenant, id] : [id]
        );
        return result.rows.map(row => row.payload);
      }

      const values = [effectiveTenant, id, persistencePrincipal.ownerId];
      const ownerClause = persistencePrincipal.role === 'user'
        ? ' AND EXISTS (SELECT 1 FROM executions x WHERE x.execution_id=events.execution_id AND x.tenant_id=events.tenant_id AND ' +
          executionCallerReadPredicate('x.payload', '$1', '$3') + ') AND ' + eventCallerReadPredicate('events.payload', '$1', '$3')
        : " AND EXISTS (SELECT 1 FROM executions x WHERE x.execution_id=events.execution_id AND x.tenant_id=events.tenant_id AND x.payload->>'userId'=$3)";
      if (boundedLimit) {
        values.push(boundedLimit);
        const result = await client.query(
          'SELECT payload FROM (SELECT payload,timestamp,event_id FROM events WHERE tenant_id=$1 AND execution_id=$2' +
          ownerClause + ' ORDER BY timestamp DESC,event_id DESC LIMIT $4) recent ORDER BY timestamp ASC,event_id ASC',
          values
        );
        return result.rows.map(row => row.payload);
      }
      const result = await client.query(
        'SELECT payload FROM events WHERE tenant_id=$1 AND execution_id=$2' +
        ownerClause + ' ORDER BY timestamp ASC,event_id ASC',
        values
      );
      return result.rows.map(row => row.payload);
    });
  }

  async findByGoalId(id, { tenantId = null } = {}) {
    const result = await this.db.query(tenantId ? 'SELECT payload FROM events WHERE tenant_id=$1 AND goal_id=$2 ORDER BY timestamp ASC' : 'SELECT payload FROM events WHERE goal_id=$1 ORDER BY timestamp ASC', tenantId ? [tenantId,id] : [id]); return result.rows.map(row => row.payload);
  }

  async findByType(type, { tenantId = null } = {}) {
    const result = await this.db.query(tenantId ? 'SELECT payload FROM events WHERE tenant_id=$1 AND type=$2 ORDER BY timestamp ASC' : 'SELECT payload FROM events WHERE type=$1 ORDER BY timestamp ASC', tenantId ? [tenantId,type] : [type]); return result.rows.map(row => row.payload);
  }

  async count({ tenantId = null } = {}) {
    const result = tenantId
      ? await this.db.query('SELECT COUNT(*)::int AS count FROM events WHERE tenant_id=$1', [tenantId])
      : await this.db.query('SELECT COUNT(*)::int AS count FROM events');
    return Number(result.rows[0].count);
  }
}

module.exports = PostgresEventRepository;
