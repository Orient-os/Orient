const {
  crypto,
  TERMINAL_EXECUTION_STATUSES,
  terminalOutcome,
  terminalConflict,
  isDeepStrictEqual,
  assertExecutionIdentityUnchanged,
  preserveExecutionIdentity,
  tenantOrLocal,
  resolveTenantId,
  assertTenant,
  withPersistencePrincipal,
  executionCallerReadPredicate,
} = require('./postgres-repository-shared');

class PostgresExecutionRepository {
  constructor(db) { this.db = db; }

  async findById(executionId, { tenantId = null, persistencePrincipal = null } = {}) {
    const effectiveTenant = resolveTenantId(tenantId, persistencePrincipal);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', async client => {
      const values = effectiveTenant ? [executionId, effectiveTenant] : [executionId];
      let where = effectiveTenant ? 'AND tenant_id=$2' : '';
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += ' AND ' + (persistencePrincipal.role === 'user'
          ? executionCallerReadPredicate('payload', '$2', '$' + values.length)
          : 'payload->>\'userId\'=$' + values.length);
      }
      const result = await client.query(
        `SELECT payload FROM executions WHERE execution_id=$1 ${where} LIMIT 1`,
        values
      );
      return result.rows.length ? result.rows[0].payload : null;
    });
  }

  async findAll({ tenantId = null, persistencePrincipal = null } = {}) {
    const effectiveTenant = resolveTenantId(tenantId, persistencePrincipal);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', async client => {
      const values = effectiveTenant ? [effectiveTenant] : [];
      let where = effectiveTenant ? 'WHERE tenant_id=$1' : '';
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += (where ? ' AND ' : 'WHERE ') + (persistencePrincipal.role === 'user'
          ? executionCallerReadPredicate('payload', '$1', '$' + values.length)
          : 'payload->>\'userId\'=$' + values.length);
      }
      const result = await client.query(
        'SELECT payload FROM executions ' + where + ' ORDER BY updated_at DESC',
        values
      );
      return result.rows.map(row => row.payload);
    });
  }

  async findPage({ tenantId = null, limit = 50, offset = 0, persistencePrincipal = null } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 10000)) : 0;
    const effectiveTenant = resolveTenantId(tenantId, persistencePrincipal);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', async client => {
      const values = effectiveTenant ? [effectiveTenant] : [];
      let where = effectiveTenant ? 'WHERE tenant_id=$1' : '';
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += (where ? ' AND ' : 'WHERE ') + (persistencePrincipal.role === 'user'
          ? executionCallerReadPredicate('payload', '$1', '$' + values.length)
          : 'payload->>\'userId\'=$' + values.length);
      }
      const countResult = await client.query('SELECT COUNT(*)::int AS total FROM executions ' + where, values);
      const pageValues = [...values, boundedLimit, boundedOffset];
      const pageResult = await client.query(
        'SELECT payload FROM executions ' + where +
        ' ORDER BY updated_at DESC, execution_id DESC LIMIT $' + (values.length + 1) +
        ' OFFSET $' + (values.length + 2),
        pageValues
      );
      return {
        total: Number(countResult.rows[0]?.total || 0),
        limit: boundedLimit,
        offset: boundedOffset,
        executions: pageResult.rows.map(row => row.payload)
      };
    });
  }

  async findByGoalId(goalId, { tenantId = null } = {}) {
    const result = await this.db.query(tenantId ? 'SELECT payload FROM executions WHERE tenant_id=$1 AND payload->>\'goalId\'=$2 ORDER BY updated_at DESC' : 'SELECT payload FROM executions WHERE payload->>\'goalId\'=$1 ORDER BY updated_at DESC', tenantId ? [tenantId,goalId] : [goalId]); return result.rows.map(row => row.payload);
  }

  async insert(execution, { tenantId = null, persistencePrincipal = null } = {}) {
    const generatedExecutionId = execution.id || execution.executionId || crypto.randomUUID();
    const normalized = {
      ...execution,
      id: generatedExecutionId,
      executionId: generatedExecutionId,
      executionVersion: Number(execution.executionVersion || 1),
      status: execution.status || 'created',
      agentLifecycle: execution.agentLifecycle || 'created',
      metadata: execution.metadata && typeof execution.metadata === 'object' ? { ...execution.metadata } : {},
      steps: Array.isArray(execution.steps) ? [...execution.steps] : [],
      observations: Array.isArray(execution.observations) ? [...execution.observations] : [],
      events: Array.isArray(execution.events) ? [...execution.events] : [],
      updatedAt: execution.updatedAt || new Date().toISOString(),
      cancellationRequested: Boolean(execution.cancellationRequested),
      cancellationReason: execution.cancellationReason || null
    };
    const effectiveTenant = tenantOrLocal(normalized.tenantId || normalized.metadata.tenantId);
    assertTenant(effectiveTenant, tenantId, 'Execution');
    normalized.tenantId = effectiveTenant;
    if (persistencePrincipal && normalized.userId !== persistencePrincipal.ownerId) {
      throw Object.assign(new Error('Execution owner does not match persistence principal'), {
        code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
      });
    }
    await withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', client =>
      client.query(
        'INSERT INTO executions(execution_id,tenant_id,payload,updated_at) VALUES($1,$2,$3,$4)',
        [normalized.executionId, effectiveTenant, normalized, normalized.updatedAt]
      )
    );
    return normalized;
  }

  async update(executionId, patch, { tenantId = null, persistencePrincipal = null } = {}) {
    let requestedTenant = tenantId || patch?.tenantId;
    if (!requestedTenant && !persistencePrincipal) {
      const existing = await this.findById(executionId);
      requestedTenant = existing?.tenantId || existing?.metadata?.tenantId || 'local';
    }
    const effectiveTenant = tenantOrLocal(requestedTenant);
    if (persistencePrincipal) assertTenant(persistencePrincipal.tenantId, effectiveTenant, 'Execution principal');
    if (persistencePrincipal && patch?.userId && patch.userId !== persistencePrincipal.ownerId) {
      throw Object.assign(new Error('Execution owner does not match persistence principal'), {
        code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
      });
    }
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', async client => {
      const ownerClause = persistencePrincipal ? " AND payload->>'userId'=$3" : '';
      const values = persistencePrincipal ? [executionId, effectiveTenant, persistencePrincipal.ownerId] : [executionId, effectiveTenant];
      const selected = await client.query(
        'SELECT payload FROM executions WHERE execution_id=$1 AND tenant_id=$2' + ownerClause + ' LIMIT 1',
        values
      );
      if (!selected.rows.length) return null;
      const current = selected.rows[0].payload;
      assertExecutionIdentityUnchanged(current, patch);
      if (TERMINAL_EXECUTION_STATUSES.includes(current.status)) {
        const requested = { ...current, ...patch, id: current.id, executionId: current.executionId };
        if (requested.status === current.status &&
            isDeepStrictEqual(terminalOutcome(current), terminalOutcome(requested))) return current;
        throw terminalConflict(current.status, requested.status);
      }
      if (current.cancellationRequested && ['completed', 'failed'].includes(patch.status)) return current;
      const updated = {
        ...current, ...patch,
        ...preserveExecutionIdentity(current, patch),
        ...(current.cancellationRequested ? { cancellationRequested: true, cancellationReason: current.cancellationReason || patch.cancellationReason || null } : {}),
        id: current.id,
        executionId: current.executionId,
        tenantId: effectiveTenant,
        updatedAt: new Date().toISOString()
      };
      const updateValues = [executionId, effectiveTenant, updated, updated.updatedAt, patch.status || ''];
      const updateOwnerClause = persistencePrincipal ? ' AND payload->>\'userId\'=$6' : '';
      if (persistencePrincipal) updateValues.push(persistencePrincipal.ownerId);
      const result = await client.query(
        `UPDATE executions
         SET payload=$3, updated_at=$4
         WHERE execution_id=$1
           AND tenant_id=$2${updateOwnerClause}
           AND COALESCE(payload->>'status', 'created') NOT IN ('completed', 'failed', 'cancelled')
           AND NOT (
             COALESCE(payload->>'cancellationRequested', 'false') = 'true'
             AND $5::text IN ('completed', 'failed')
           )
         RETURNING payload`,
        updateValues
      );
      if (result.rows.length) return result.rows[0].payload;
      const latest = await client.query(
        'SELECT payload FROM executions WHERE execution_id=$1 AND tenant_id=$2' + ownerClause + ' LIMIT 1',
        values
      );
      if (!latest.rows.length) return null;
      const latestPayload = latest.rows[0].payload;
      if (TERMINAL_EXECUTION_STATUSES.includes(latestPayload.status)) {
        const requested = { ...latestPayload, ...patch, id: latestPayload.id, executionId: latestPayload.executionId };
        if (requested.status === latestPayload.status &&
            isDeepStrictEqual(terminalOutcome(latestPayload), terminalOutcome(requested))) return latestPayload;
        throw terminalConflict(latestPayload.status, requested.status);
      }
      if (latestPayload.cancellationRequested && ['completed', 'failed'].includes(patch.status)) return latestPayload;
      return latestPayload;
    });
  }

  async requestCancellation(executionId, reason = 'Execution cancellation requested', { tenantId = null, persistencePrincipal = null } = {}) {
    if (!executionId) throw new TypeError('executionId is required');
    const effectiveTenant = tenantOrLocal(tenantId);
    const updatedAt = new Date().toISOString();
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Execution principal', async client => {
      const ownerClause = persistencePrincipal ? " AND payload->>'userId'=$5" : '';
      const values = [
        executionId,
        effectiveTenant,
        String(reason || 'Execution cancellation requested'),
        updatedAt
      ];
      if (persistencePrincipal) values.push(persistencePrincipal.ownerId);
      const result = await client.query(
        `UPDATE executions
         SET payload = jsonb_set(
           jsonb_set(payload, '{cancellationRequested}', 'true'::jsonb, true),
           '{cancellationReason}', to_jsonb($3::text), true
         ),
         updated_at = $4
         WHERE execution_id=$1
           AND tenant_id=$2${ownerClause}
           AND COALESCE(payload->>'status','created') NOT IN ('completed','failed','cancelled')
         RETURNING payload`,
        values
      );
      if (result.rows.length) return result.rows[0].payload;
      const latest = await client.query(
        'SELECT payload FROM executions WHERE execution_id=$1 AND tenant_id=$2' +
        (persistencePrincipal ? " AND payload->>'userId'=$3" : '') + ' LIMIT 1',
        persistencePrincipal ? [executionId, effectiveTenant, persistencePrincipal.ownerId] : [executionId, effectiveTenant]
      );
      return latest.rows.length ? latest.rows[0].payload : null;
    });
  }

  async deleteById(executionId, { tenantId = null } = {}) {
    const result = await this.db.query(
      tenantId
        ? 'DELETE FROM executions WHERE execution_id=$1 AND tenant_id=$2'
        : 'DELETE FROM executions WHERE execution_id=$1',
      tenantId ? [executionId, tenantId] : [executionId]
    );
    return result.rowCount === 1;
  }

  async count({ tenantId = null } = {}) {
    const result = tenantId
      ? await this.db.query('SELECT COUNT(*)::int AS count FROM executions WHERE tenant_id=$1', [tenantId])
      : await this.db.query('SELECT COUNT(*)::int AS count FROM executions');
    return Number(result.rows[0].count);
  }
}

module.exports = PostgresExecutionRepository;
