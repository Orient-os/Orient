const {
  crypto,
  tenantOrLocal,
  resolveTenantId,
  assertTenant,
  withPersistencePrincipal,
} = require('./postgres-repository-shared');

class PostgresCheckpointRepository {
  constructor(db) { this.db = db; }

  stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(item => this.stableStringify(item)).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + this.stableStringify(value[key])).join(',') + '}';
  }

  digest(snapshot) {
    return crypto.createHash('sha256').update(this.stableStringify(snapshot)).digest('hex');
  }

  async save(snapshot, { reason = 'step_completed', tenantId = null, persistencePrincipal = null, transactionClient = null } = {}) {
    if (!snapshot?.executionId) throw new TypeError('snapshot.executionId is required');
    const effectiveTenant = tenantOrLocal(snapshot.tenantId || snapshot.metadata?.tenantId);
    assertTenant(effectiveTenant, tenantId, 'Checkpoint');
    if (persistencePrincipal && snapshot.userId !== persistencePrincipal.ownerId) {
      throw Object.assign(new Error('Checkpoint owner does not match persistence principal'), { code: 'PERSISTENCE_PRINCIPAL_MISMATCH' });
    }
    const snapshotCopy = JSON.parse(JSON.stringify(snapshot));
    const digest = this.digest(snapshotCopy);
    const checkpointId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const persist = async client => {
      if (persistencePrincipal) {
        const ownerExecution = await client.query(
          "SELECT 1 FROM executions WHERE execution_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3 LIMIT 1",
          [snapshot.executionId, effectiveTenant, persistencePrincipal.ownerId]
        );
        if (!ownerExecution.rows.length) {
          throw Object.assign(new Error('Checkpoint execution is not owned by the persistence principal'), {
            code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
          });
        }
      }
      const collision = await client.query(
        'SELECT tenant_id FROM checkpoints WHERE execution_id=$1 AND tenant_id<>$2 LIMIT 1 FOR UPDATE',
        [snapshot.executionId,effectiveTenant]
      );
      if (collision.rows.length && collision.rows[0].tenant_id !== effectiveTenant) {
        const error = new Error('Checkpoint tenant collision');
        error.code = 'CHECKPOINT_TENANT_COLLISION';
        throw error;
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[snapshot.executionId]);
      const sequenceResult = await client.query(
        'SELECT COALESCE(MAX(sequence),0)+1 AS next_sequence FROM checkpoints WHERE execution_id=$1',
        [snapshot.executionId]
      );
      const sequence = Number(sequenceResult.rows[0].next_sequence);
      const result = await client.query(
        `INSERT INTO checkpoints(execution_id,tenant_id,sequence,checkpoint_id,reason,created_at,snapshot,snapshot_sha256)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING execution_id,tenant_id,sequence,checkpoint_id,reason,created_at,snapshot,snapshot_sha256`,
        [snapshot.executionId,effectiveTenant,sequence,checkpointId,reason,createdAt,snapshotCopy,digest]
      );
      return result.rows[0];
    };
    const persisted = transactionClient
      ? await persist(transactionClient)
      : persistencePrincipal
        ? await withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Checkpoint principal', persist)
        : await this.db.transaction(persist);
    return this.toModel(persisted);
  }

  toModel(row) {
    return {
      checkpointId: row.checkpoint_id, executionId: row.execution_id,
      sequence: Number(row.sequence), reason: row.reason,
      createdAt: row.created_at, snapshot: row.snapshot,
      snapshotSha256: row.snapshot_sha256
    };
  }

  async findLatest(executionId, { verify = true, tenantId = null, persistencePrincipal = null } = {}) {
    const effectiveTenant = resolveTenantId(tenantId, persistencePrincipal);
    const result = await withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Checkpoint principal', client => {
      const values = [executionId];
      let where = 'execution_id=$1';
      if (effectiveTenant) {
        values.push(effectiveTenant);
        where += ' AND tenant_id=$' + values.length;
      }
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += ' AND snapshot->>\'userId\'=$' + values.length;
      }
      return client.query(
        'SELECT * FROM checkpoints WHERE ' + where + ' ORDER BY sequence DESC LIMIT 1',
        values
      );
    });
    if (!result.rows.length) return null;
    const row = result.rows[0];
    if (verify && row.snapshot_sha256 !== this.digest(row.snapshot)) {
      const error = new Error(`Checkpoint integrity verification failed: ${executionId}`);
      error.code = 'CHECKPOINT_INTEGRITY_FAILED';
      throw error;
    }
    return this.toModel(row);
  }

  async acquireResumeLease(executionId, { tenantId = null, leaseDurationMs = 30000, persistencePrincipal = null } = {}) {
    if (!executionId) throw new TypeError('executionId is required');
    if (!Number.isInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError('leaseDurationMs must be a positive integer');
    }

    const effectiveTenant = tenantOrLocal(tenantId);
    const leaseId = crypto.randomUUID();
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Resume lease principal', async client => {
      const ownerClause = persistencePrincipal ? " AND c.snapshot->>'userId'=$5" : '';
      const insertValues = [executionId, effectiveTenant, leaseId, leaseDurationMs];
      if (persistencePrincipal) insertValues.push(persistencePrincipal.ownerId);
      const result = await client.query(
        `INSERT INTO execution_resume_leases(execution_id,tenant_id,lease_id,acquired_at,expires_at)
         SELECT c.execution_id,c.tenant_id,$3,NOW(),NOW()+($4::double precision * INTERVAL '1 millisecond')
         FROM checkpoints c
         WHERE c.execution_id=$1 AND c.tenant_id=$2${ownerClause}
         ORDER BY c.sequence DESC
         LIMIT 1
         ON CONFLICT (execution_id) DO UPDATE SET
           tenant_id=EXCLUDED.tenant_id,
           lease_id=EXCLUDED.lease_id,
           acquired_at=EXCLUDED.acquired_at,
           expires_at=EXCLUDED.expires_at
         WHERE execution_resume_leases.tenant_id=EXCLUDED.tenant_id
           AND execution_resume_leases.expires_at <= NOW()
         RETURNING lease_id,acquired_at,expires_at`,
        insertValues
      );

      if (result.rows.length) {
        const row = result.rows[0];
        return {
          leaseId: row.lease_id,
          acquiredAt: new Date(row.acquired_at).toISOString(),
          expiresAt: new Date(row.expires_at).toISOString(),
          expiresAtMs: new Date(row.expires_at).getTime()
        };
      }

      const checkpointValues = persistencePrincipal
        ? [executionId, effectiveTenant, persistencePrincipal.ownerId]
        : [executionId, effectiveTenant];
      const checkpointOwnerClause = persistencePrincipal ? " AND snapshot->>'userId'=$3" : '';
      const checkpoint = await client.query(
        'SELECT 1 FROM checkpoints WHERE execution_id=$1 AND tenant_id=$2' + checkpointOwnerClause + ' LIMIT 1',
        checkpointValues
      );
      if (!checkpoint.rows.length) return null;

      const existing = await client.query(
        'SELECT tenant_id,expires_at FROM execution_resume_leases WHERE execution_id=$1 LIMIT 1',
        [executionId]
      );
      if (existing.rows.length && existing.rows[0].tenant_id !== effectiveTenant) return null;

      const error = new Error('Execution resume lease is already held');
      error.code = 'CHECKPOINT_RESUME_LEASE_HELD';
      throw error;
    });
  }

  async renewResumeLease(executionId, leaseId, { tenantId = null, leaseDurationMs = 30000, persistencePrincipal = null } = {}) {
    if (!executionId || !leaseId) return null;
    if (!Number.isInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError('leaseDurationMs must be a positive integer');
    }
    const effectiveTenant = tenantOrLocal(tenantId);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Resume lease principal', async client => {
      const ownerClause = persistencePrincipal
        ? " AND EXISTS (SELECT 1 FROM checkpoints c WHERE c.execution_id=execution_resume_leases.execution_id AND c.tenant_id=execution_resume_leases.tenant_id AND c.snapshot->>'userId'=$5)"
        : '';
      const values = [executionId, effectiveTenant, leaseId, leaseDurationMs];
      if (persistencePrincipal) values.push(persistencePrincipal.ownerId);
      const result = await client.query(
        `UPDATE execution_resume_leases
         SET expires_at=NOW()+($4::double precision * INTERVAL '1 millisecond')
         WHERE execution_id=$1 AND tenant_id=$2 AND lease_id=$3 AND expires_at>NOW()${ownerClause}
         RETURNING lease_id,acquired_at,expires_at`,
        values
      );
      if (!result.rows.length) return null;
      const row = result.rows[0];
      return {
        leaseId: row.lease_id,
        acquiredAt: new Date(row.acquired_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
        expiresAtMs: new Date(row.expires_at).getTime()
      };
    });
  }

  async releaseResumeLease(executionId, leaseId, { tenantId = null, persistencePrincipal = null } = {}) {
    if (!executionId || !leaseId) return false;
    const effectiveTenant = tenantOrLocal(tenantId);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Resume lease principal', async client => {
      const ownerClause = persistencePrincipal
        ? " AND EXISTS (SELECT 1 FROM checkpoints c WHERE c.execution_id=execution_resume_leases.execution_id AND c.tenant_id=execution_resume_leases.tenant_id AND c.snapshot->>'userId'=$4)"
        : '';
      const values = [executionId, effectiveTenant, leaseId];
      if (persistencePrincipal) values.push(persistencePrincipal.ownerId);
      const result = await client.query(
        'DELETE FROM execution_resume_leases WHERE execution_id=$1 AND tenant_id=$2 AND lease_id=$3' + ownerClause,
        values
      );
      return result.rowCount === 1;
    });
  }

  async delete(executionId, { tenantId = null } = {}) {
    const result = await this.db.query(
      tenantId ? 'DELETE FROM checkpoints WHERE execution_id=$1 AND tenant_id=$2' : 'DELETE FROM checkpoints WHERE execution_id=$1',
      tenantId ? [executionId, tenantId] : [executionId]
    );
    return result.rowCount === 1;
  }

  async count({ tenantId = null } = {}) {
    const result = tenantId
      ? await this.db.query('SELECT COUNT(*)::int AS count FROM checkpoints WHERE tenant_id=$1', [tenantId])
      : await this.db.query('SELECT COUNT(*)::int AS count FROM checkpoints');
    return Number(result.rows[0].count);
  }
}

module.exports = PostgresCheckpointRepository;
