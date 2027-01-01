const {
  sanitizeWorkflowSnapshotErrors,
  validateAcknowledgement,
  prepareAcknowledgement,
  assertPersistencePrincipal,
  assertPrincipalTenant,
  assertRecordBelongsToPrincipal,
  assertWorkerPersistencePrincipal,
  tenantOrLocal,
  assertTenant,
  withPersistencePrincipal,
} = require('./postgres-repository-shared');

class PostgresWorkflowRepository {
  constructor(db, workerRegistry = null) { this.db = db; this.workerRegistry = workerRegistry; }

  async createWithEvents(instance, events, { persistencePrincipal = null } = {}) {
    if (!this.eventRepository || typeof this.eventRepository.appendMissionEvent !== 'function') {
      throw Object.assign(new Error('Atomic workflow creation requires a mission event repository'), { code: 'WORKFLOW_ATOMIC_EVENT_STORE_REQUIRED' });
    }
    if (!Array.isArray(events) || events.length < 1) throw new TypeError('Initial workflow events are required');
    const item = typeof instance.toJSON === 'function' ? instance.toJSON() : { ...instance };
    const effectiveTenant = tenantOrLocal(item.tenantId);
    const owner = persistencePrincipal ? assertPersistencePrincipal(persistencePrincipal) : null;
    if (owner && (owner.tenantId !== effectiveTenant || item.userId !== owner.ownerId)) {
      throw Object.assign(new Error('Workflow identity does not match the owner persistence principal'), { code: 'PERSISTENCE_PRINCIPAL_MISMATCH' });
    }
    const persist = async client => {
      const inserted = await client.query(
        `INSERT INTO workflows(workflow_id,tenant_id,state,updated_at,payload)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id) DO NOTHING RETURNING workflow_id`,
        [item.workflowId, effectiveTenant, item.state, item.updatedAt || new Date().toISOString(), item]
      );
      if (inserted.rowCount !== 1) {
        throw Object.assign(new Error('Workflow ID already exists; creation cannot overwrite another owner'), { code: 'WORKFLOW_ID_CONFLICT' });
      }
      for (const event of events) {
        await this.eventRepository.appendMissionEvent(event, {
          tenantId: effectiveTenant,
          ...(owner ? { persistencePrincipal: owner } : {}),
          transactionClient: client
        });
      }
      return item;
    };
    return owner ? this.db.transactionWithPrincipal(owner, persist) : this.db.transaction(persist);
  }

  async save(instance, tenantId = null, { workerPrincipal = null, persistencePrincipal = null } = {}) {
    const item = sanitizeWorkflowSnapshotErrors(typeof instance.toJSON === 'function' ? instance.toJSON() : { ...instance });
    const effectiveTenant = tenantOrLocal(item.tenantId);
    assertTenant(effectiveTenant, tenantId, 'Workflow');
    if (workerPrincipal && persistencePrincipal) {
      throw Object.assign(new Error('Workflow writes must use either worker lease authority or owner authority, not both'), {
        code: 'WORKFLOW_AUTHORITY_AMBIGUOUS'
      });
    }
    const fencingToken = Number(item.metadata?.fencingToken || 0);
    if (fencingToken > 0) {
      const principal = assertWorkerPersistencePrincipal(workerPrincipal, { requireLease: true });
      if (principal.tenantId !== effectiveTenant || principal.workflowId !== item.workflowId ||
          principal.fencingToken !== fencingToken) {
        throw Object.assign(new Error('Worker principal does not match workflow write lease'), {
          code: 'WORKFLOW_FENCING_REJECTED'
        });
      }
      if (typeof this.db.transactionWithWorkerPrincipal !== 'function') {
        throw Object.assign(new Error('Worker-scoped PostgreSQL transactions are required'), {
          code: 'WORKER_PRINCIPAL_TRANSACTION_REQUIRED'
        });
      }
      return this.db.transactionWithWorkerPrincipal(principal, async client => {
        const worker = await client.query(
          `SELECT 1 FROM worker_nodes
           WHERE tenant_id=$1 AND worker_id=$2 AND session_id=$3
             AND status='READY' AND expires_at > NOW()
           FOR UPDATE`,
          [effectiveTenant, principal.workerId, principal.sessionId]
        );
        if (worker.rowCount !== 1) {
          throw Object.assign(new Error('Worker session is no longer active'), { code: 'WORKER_SESSION_LOST' });
        }
        const result = await client.query(
          `UPDATE workflows
           SET state=$3,updated_at=$4,payload=$5
           WHERE workflow_id=$1 AND tenant_id=$2
             AND EXISTS (
               SELECT 1 FROM workflow_leases
               WHERE workflow_id=$1 AND tenant_id=$2 AND lease_id=$6
                 AND worker_id=$7 AND worker_session_id=$8
                 AND fencing_token=$9 AND expires_at > NOW()
             )`,
          [item.workflowId, effectiveTenant, item.state, item.updatedAt || new Date().toISOString(),
            item, principal.leaseId, principal.workerId, principal.sessionId, principal.fencingToken]
        );
        if (result.rowCount !== 1) {
          throw Object.assign(new Error('Workflow write rejected by worker session and durable fencing'), {
            code: 'WORKFLOW_FENCING_REJECTED'
          });
        }
        return item;
      }, { requireLease: true });
    }
    if (persistencePrincipal) {
      const owner = assertPersistencePrincipal(persistencePrincipal);
      if (owner.tenantId !== effectiveTenant || item.userId !== owner.ownerId) {
        throw Object.assign(new Error('Workflow identity does not match the owner persistence principal'), {
          code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
        });
      }
      return withPersistencePrincipal(this.db, owner, effectiveTenant, 'Workflow principal', async client => {
        const current = await client.query(
          "SELECT workflow_id FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3 FOR UPDATE",
          [item.workflowId, effectiveTenant, owner.ownerId]
        );
        if (current.rowCount !== 1) {
          const inserted = await client.query(
            `INSERT INTO workflows(workflow_id,tenant_id,state,updated_at,payload)
             VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id) DO NOTHING RETURNING workflow_id`,
            [item.workflowId, effectiveTenant, item.state, item.updatedAt || new Date().toISOString(), item]
          );
          if (inserted.rowCount === 1) return item;
          throw Object.assign(new Error('Workflow not found for the authenticated owner'), {
            code: 'WORKFLOW_NOT_FOUND'
          });
        }
        const activeDispatchClaim = await client.query(
          'SELECT 1 FROM workflow_dispatch_claims WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at > NOW() LIMIT 1',
          [item.workflowId, effectiveTenant]
        );
        if (activeDispatchClaim.rowCount > 0) {
          throw Object.assign(new Error('Owner workflow write rejected while a durable worker dispatch claim is active'), {
            code: 'WORKFLOW_DISPATCH_CLAIM_HELD'
          });
        }
        const activeLease = await client.query(
          'SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at > NOW() LIMIT 1',
          [item.workflowId, effectiveTenant]
        );
        if (activeLease.rowCount > 0) {
          throw Object.assign(new Error('Owner workflow write rejected while a durable worker lease is active'), {
            code: 'WORKFLOW_LEASE_HELD'
          });
        }
        const updated = await client.query(
          "UPDATE workflows SET state=$4,updated_at=$5,payload=$6 WHERE workflow_id=$1 AND tenant_id=$2 AND payload->>'userId'=$3",
          [item.workflowId, effectiveTenant, owner.ownerId, item.state, item.updatedAt || new Date().toISOString(), item]
        );
        if (updated.rowCount !== 1) {
          throw Object.assign(new Error('Owner workflow write did not update its target row'), {
            code: 'WORKFLOW_NOT_FOUND'
          });
        }
        return item;
      });
    }
    if (workerPrincipal) {
      throw Object.assign(new Error('A lease-bound workflow write requires a persisted fencing token'), {
        code: 'WORKFLOW_FENCING_REJECTED'
      });
    }
    if (typeof this.db.transaction !== 'function') {
      throw Object.assign(new Error('Transactional workflow writes are required'), {
        code: 'WORKFLOW_TRANSACTION_REQUIRED'
      });
    }
    return this.db.transaction(async client => {
      let current = await client.query(
        'SELECT workflow_id FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 FOR UPDATE',
        [item.workflowId, effectiveTenant]
      );
      if (current.rowCount !== 1) {
        const inserted = await client.query(
          `INSERT INTO workflows(workflow_id,tenant_id,state,updated_at,payload)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id) DO NOTHING RETURNING workflow_id`,
          [item.workflowId, effectiveTenant, item.state, item.updatedAt || new Date().toISOString(), item]
        );
        if (inserted.rowCount === 1) return item;
        current = await client.query(
          'SELECT workflow_id FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 FOR UPDATE',
          [item.workflowId, effectiveTenant]
        );
        if (current.rowCount !== 1) {
          throw Object.assign(new Error('Workflow identity changed during persistence'), {
            code: 'WORKFLOW_CONCURRENT_WRITE'
          });
        }
      }
      const activeLease = await client.query(
        'SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at > NOW() LIMIT 1',
        [item.workflowId, effectiveTenant]
      );
      if (activeLease.rowCount > 0) {
        throw Object.assign(new Error('Unleased workflow write rejected while a durable worker lease is active'), {
          code: 'WORKFLOW_LEASE_HELD'
        });
      }
      const updated = await client.query(
        'UPDATE workflows SET state=$3,updated_at=$4,payload=$5 WHERE workflow_id=$1 AND tenant_id=$2',
        [item.workflowId, effectiveTenant, item.state, item.updatedAt || new Date().toISOString(), item]
      );
      if (updated.rowCount !== 1) {
        throw Object.assign(new Error('Unleased workflow write did not update its target row'), {
          code: 'WORKFLOW_CONCURRENT_WRITE'
        });
      }
      return item;
    });
  }

  async claimQueued({tenantId='local',workerId,limit=100,claimTtlMs=5000,workerCapabilities=[],agingQuantumMs=30000,workerPrincipal=null}={}) {
    if (!workerId) throw new TypeError('workerId is required');
    const principal = assertWorkerPersistencePrincipal(workerPrincipal);
    const effectiveTenant = tenantOrLocal(tenantId);
    if (principal.tenantId !== effectiveTenant || principal.workerId !== workerId) {
      throw Object.assign(new Error('Worker principal does not match dispatch claim identity'), { code: 'WORKER_PERSISTENCE_PRINCIPAL_MISMATCH' });
    }
    const safeLimit=Math.max(1,Math.min(1000,Number(limit)||100));
    const capabilities=Array.isArray(workerCapabilities)
      ? [...new Set(workerCapabilities.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim()))]
      : [];
    const principalCapabilities = new Set(principal.capabilities);
    if (capabilities.some(capability => !principalCapabilities.has(capability))) {
      throw Object.assign(new Error('Requested worker capabilities exceed principal authority'), { code: 'WORKER_CAPABILITY_MISMATCH' });
    }
    const safeAgingQuantumMs=Math.max(1000,Number(agingQuantumMs)||30000);
    const expiresAt=new Date(Date.now()+Math.max(1000,Number(claimTtlMs)||5000)).toISOString();
    if (typeof this.db.transactionWithWorkerPrincipal !== 'function') {
      throw Object.assign(new Error('Worker-scoped PostgreSQL transactions are required'), { code: 'WORKER_PRINCIPAL_TRANSACTION_REQUIRED' });
    }
    return this.db.transactionWithWorkerPrincipal(principal, async client => {
      if (this.workerRegistry) {
        const worker = await client.query(
          'SELECT worker_id,session_id,capabilities,status,expires_at FROM worker_nodes WHERE tenant_id=$1 AND worker_id=$2 FOR UPDATE',
          [effectiveTenant, workerId]
        );
        if (!worker.rows.length || worker.rows[0].session_id !== principal.sessionId ||
            new Date(worker.rows[0].expires_at).getTime() <= Date.now()) {
          const error = new Error('Worker session is not registered or its lease has expired');
          error.code = 'WORKER_SESSION_LOST';
          throw error;
        }
        if (worker.rows[0].status !== 'READY') {
          const error = new Error('Worker is not ready to claim work');
          error.code = 'WORKER_NOT_READY';
          throw error;
        }
        const registeredCapabilities = Array.isArray(worker.rows[0].capabilities)
          ? [...new Set(worker.rows[0].capabilities.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
          : [];
        const missing = capabilities.filter(capability => !registeredCapabilities.includes(capability));
        if (missing.length) {
          const error = new Error('Worker claim capabilities are not registered');
          error.code = 'WORKER_CAPABILITY_MISMATCH';
          error.missingCapabilities = missing;
          throw error;
        }
      }
      await client.query('DELETE FROM workflow_dispatch_claims WHERE tenant_id=$1 AND expires_at <= NOW()',[effectiveTenant]);
      const result=await client.query(
        `WITH candidates AS (
           SELECT w.workflow_id FROM workflows w
           WHERE w.tenant_id=$1 AND w.state IN ('QUEUED','WAITING','RECOVERING','RUNNING')
             AND COALESCE(w.payload->'metadata'->>'approvalBlocked','false') <> 'true'
             AND COALESCE(w.payload->'metadata'->'requiredCapabilities','[]'::jsonb) <@ $4::jsonb
             AND NOT EXISTS (SELECT 1 FROM workflow_dispatch_claims c WHERE c.tenant_id=w.tenant_id AND c.workflow_id=w.workflow_id AND c.expires_at > NOW())
             AND NOT EXISTS (SELECT 1 FROM workflow_leases l WHERE l.tenant_id=w.tenant_id AND l.workflow_id=w.workflow_id AND l.expires_at > NOW())
           ORDER BY (
             COALESCE((w.payload->>'priority')::int,0)
             + FLOOR(GREATEST(0,EXTRACT(EPOCH FROM (NOW()-w.updated_at))*1000) / $5)
           ) DESC, w.updated_at ASC
           FOR UPDATE SKIP LOCKED LIMIT $2
         )
         INSERT INTO workflow_dispatch_claims(tenant_id,workflow_id,worker_id,worker_session_id,claimed_at,expires_at)
         SELECT $1,workflow_id,$3,$7,NOW(),$6 FROM candidates
         ON CONFLICT (tenant_id,workflow_id) DO NOTHING RETURNING workflow_id`,
        [effectiveTenant,safeLimit,workerId,JSON.stringify(capabilities),safeAgingQuantumMs,expiresAt,principal.sessionId]
      );
      if(!result.rows.length) return [];
      const ids=result.rows.map(row=>row.workflow_id);
      const workflows=await client.query('SELECT payload FROM workflows WHERE tenant_id=$1 AND workflow_id=ANY($2::text[])',[effectiveTenant,ids]);
      const byId=new Map(workflows.rows.map(row=>[row.payload.workflowId,row.payload]));
      return ids.map(id=>byId.get(id)).filter(Boolean);
    });
  }

  async releaseDispatchClaim(workflowId,workerId,tenantId='local',{workerPrincipal=null}={}) {
    const principal = assertWorkerPersistencePrincipal(workerPrincipal);
    const effectiveTenant = tenantOrLocal(tenantId);
    if (principal.tenantId !== effectiveTenant || principal.workerId !== workerId) {
      throw Object.assign(new Error('Worker principal does not match dispatch release identity'), { code: 'WORKER_PERSISTENCE_PRINCIPAL_MISMATCH' });
    }
    return this.db.transactionWithWorkerPrincipal(principal, async client => {
      const result=await client.query(
        'DELETE FROM workflow_dispatch_claims WHERE tenant_id=$1 AND workflow_id=$2 AND worker_id=$3 AND worker_session_id=$4',
        [effectiveTenant,workflowId,workerId,principal.sessionId]
      );
      return result.rowCount===1;
    });
  }

  async repair(instance, { tenantId = null, expectedRevision = 0, targetRevision, persistencePrincipal = null } = {}) {
    const item = sanitizeWorkflowSnapshotErrors(typeof instance.toJSON === 'function' ? instance.toJSON() : { ...instance });
    const effectiveTenant = tenantOrLocal(item.tenantId);
    assertTenant(effectiveTenant, tenantId, 'Workflow');
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0 ||
        !Number.isInteger(targetRevision) || targetRevision < expectedRevision) {
      throw Object.assign(new Error('Invalid workflow repair revision'), {
        code: 'WORKFLOW_REPAIR_REVISION_INVALID'
      });
    }
    const principal = persistencePrincipal === null ? null : assertPrincipalTenant(persistencePrincipal, effectiveTenant);
    if (principal) assertRecordBelongsToPrincipal(item, principal, { forWrite: true });
    const repair = async client => {
      const current = await client.query(
        'SELECT payload FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 FOR UPDATE',
        [item.workflowId, effectiveTenant]
      );
      if (current.rowCount) {
        if (principal) assertRecordBelongsToPrincipal(current.rows[0].payload, principal, { forWrite: true });
        const revision = Number(current.rows[0].payload?.checkpoint?.revision || 0);
        const expectedLastSavedAt = item.checkpoint?.lastSavedAt || null;
        const currentLastSavedAt = current.rows[0].payload?.checkpoint?.lastSavedAt || null;
        if (revision !== expectedRevision || currentLastSavedAt !== expectedLastSavedAt) {
          throw Object.assign(new Error('Stale workflow checkpoint during repair'), {
            code: 'WORKFLOW_CHECKPOINT_CONFLICT'
          });
        }
        const activeClaim = await client.query(
          'SELECT 1 FROM workflow_dispatch_claims WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at > NOW() LIMIT 1',
          [item.workflowId, effectiveTenant]
        );
        if (activeClaim.rowCount > 0) {
          throw Object.assign(new Error('Workflow repair rejected while a worker dispatch claim is active'), {
            code: 'WORKFLOW_DISPATCH_CLAIM_HELD'
          });
        }
        const activeLease = await client.query(
          'SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND tenant_id=$2 AND expires_at > NOW() LIMIT 1',
          [item.workflowId, effectiveTenant]
        );
        if (activeLease.rowCount > 0) {
          throw Object.assign(new Error('Workflow repair rejected while a worker lease is active'), {
            code: 'WORKFLOW_LEASE_HELD'
          });
        }
      } else if (expectedRevision !== 0) {
        throw Object.assign(new Error('Workflow snapshot disappeared during repair'), {
          code: 'WORKFLOW_CHECKPOINT_CONFLICT'
        });
      }
      item.checkpoint = { revision: targetRevision, lastSavedAt: new Date().toISOString() };
      if (!current.rowCount) {
        const inserted = await client.query(
          'INSERT INTO workflows(workflow_id,tenant_id,state,updated_at,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id) DO NOTHING RETURNING workflow_id',
          [item.workflowId, effectiveTenant, item.state, item.updatedAt || item.checkpoint.lastSavedAt, item]
        );
        if (inserted.rowCount !== 1) {
          throw Object.assign(new Error('Workflow snapshot changed during repair'), {
            code: 'WORKFLOW_CHECKPOINT_CONFLICT'
          });
        }
      } else {
        const updated = await client.query(
          "UPDATE workflows SET state=$3,updated_at=$4,payload=$5 WHERE workflow_id=$1 AND tenant_id=$2 AND COALESCE((payload->'checkpoint'->>'revision')::int,0)=$6",
          [item.workflowId, effectiveTenant, item.state, item.updatedAt || item.checkpoint.lastSavedAt, item, expectedRevision]
        );
        if (updated.rowCount !== 1) {
          throw Object.assign(new Error('Workflow checkpoint changed during repair'), {
            code: 'WORKFLOW_CHECKPOINT_CONFLICT'
          });
        }
      }
      if (typeof instance?.setCheckpointRevision === 'function') {
        instance.setCheckpointRevision(targetRevision, item.checkpoint.lastSavedAt);
      }
      return item;
    };
    return principal
      ? withPersistencePrincipal(this.db, principal, effectiveTenant, 'Workflow principal', repair)
      : this.db.transaction(repair);
  }

  async requestCancellation(workflowId, tenantId = null) {
    const effectiveTenant = tenantOrLocal(tenantId);
    return this.db.transaction(async client => {
      const result = await client.query(
        'SELECT payload,state FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 FOR UPDATE',
        [workflowId, effectiveTenant]
      );
      if (!result.rows.length) return false;
      const payload = { ...result.rows[0].payload, cancelRequested: true, updatedAt: new Date().toISOString() };
      const state = ['CREATED','QUEUED','WAITING','RECOVERING'].includes(result.rows[0].state) ? 'CANCELLED' : result.rows[0].state;
      payload.state = state;
      await client.query(
        'UPDATE workflows SET state=$3,updated_at=$4,payload=$5 WHERE workflow_id=$1 AND tenant_id=$2',
        [workflowId,effectiveTenant,state,payload.updatedAt,payload]
      );
      return payload;
    });
  }

  async findById(workflowId, tenantId = null, { persistencePrincipal = null } = {}) {
    const effectiveTenant = tenantId ? tenantOrLocal(tenantId) : (persistencePrincipal?.tenantId || null);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Workflow principal', async client => {
      const values = [workflowId];
      let where = 'workflow_id=$1';
      if (effectiveTenant) {
        values.push(effectiveTenant);
        where += ' AND tenant_id=' + '$' + values.length;
      }
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += " AND payload->>'userId'=" + '$' + values.length;
      }
      const result = await client.query('SELECT payload FROM workflows WHERE ' + where + ' LIMIT 1', values);
      return result.rows.length ? result.rows[0].payload : null;
    });
  }

  async findByApprovalExecutionId({ executionId, tenantId = null, persistencePrincipal = null } = {}) {
    if (!executionId) return null;
    const values = [String(executionId)];
    const effectiveTenant = tenantId ? tenantOrLocal(tenantId) : (persistencePrincipal?.tenantId || null);
    let tenantClause = '';
    if (effectiveTenant) {
      values.push(effectiveTenant);
      tenantClause = ' AND tenant_id=' + '$' + values.length;
    }
    if (persistencePrincipal) {
      values.push(persistencePrincipal.ownerId);
      tenantClause += " AND payload->>'userId'=" + '$' + values.length;
    }
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Workflow principal', async client => {
      const result = await client.query(
        "SELECT payload FROM workflows WHERE payload->'metadata'->>'approvalBlocked'='true' " +
        "AND payload->'metadata'->>'approvalExecutionId'=$1" + tenantClause +
        ' ORDER BY updated_at DESC LIMIT 1',
        values
      );
      return result.rows.length ? result.rows[0].payload : null;
    });
  }

  async findAll({ tenantId = null, persistencePrincipal = null } = {}) {
    const effectiveTenant = tenantId ? tenantOrLocal(tenantId) : (persistencePrincipal?.tenantId || null);
    return withPersistencePrincipal(this.db, persistencePrincipal, effectiveTenant, 'Workflow principal', async client => {
      const values = [];
      let where = '';
      if (effectiveTenant) {
        values.push(effectiveTenant);
        where = 'WHERE tenant_id=' + '$' + values.length;
      }
      if (persistencePrincipal) {
        values.push(persistencePrincipal.ownerId);
        where += (where ? ' AND ' : 'WHERE ') + "payload->>'userId'=" + '$' + values.length;
      }
      const result = await client.query('SELECT payload FROM workflows ' + where + ' ORDER BY updated_at DESC', values);
      return result.rows.map(row => row.payload);
    });
  }

  async findPendingPublications({ tenantId = null, limit = 100 } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 100;
    const pendingArray = `CASE
      WHEN jsonb_typeof(payload->'metadata'->'pendingPublications')='array'
      THEN jsonb_array_length(payload->'metadata'->'pendingPublications')
      ELSE 0
    END > 0`;
    const result = tenantId
      ? await this.db.query(
        "SELECT payload FROM workflows WHERE tenant_id=$1 AND payload->'metadata'->>'approvalBlocked'='true' AND " +
          pendingArray + ' ORDER BY updated_at ASC LIMIT $2',
        [tenantId, boundedLimit]
      )
      : await this.db.query(
        "SELECT payload FROM workflows WHERE payload->'metadata'->>'approvalBlocked'='true' AND " +
          pendingArray + ' ORDER BY updated_at ASC LIMIT $1',
        [boundedLimit]
      );
    return result.rows.map(row => row.payload);
  }

  async acknowledgePendingPublications(workflowId, tenantId, eventIds = []) {
    const acknowledgedIds = validateAcknowledgement(workflowId, tenantId, eventIds);
    return this.db.transaction(async client => {
      const result = await client.query(
        'SELECT payload FROM workflows WHERE workflow_id=$1 AND tenant_id=$2 FOR UPDATE',
        [workflowId, tenantId]
      );
      if (!result.rows.length) {
        throw Object.assign(new Error('Workflow not found for outbox acknowledgement'), {
          code: 'WORKFLOW_NOT_FOUND'
        });
      }
      const { updated, receipt } = prepareAcknowledgement(result.rows[0].payload, acknowledgedIds);
      if (!updated) return receipt;
      const written = await client.query(
        'UPDATE workflows SET payload=$3,updated_at=$4 WHERE workflow_id=$1 AND tenant_id=$2',
        [workflowId, tenantId, updated, receipt.lastSavedAt]
      );
      if (written.rowCount !== 1) {
        throw Object.assign(new Error('Workflow outbox acknowledgement did not update its locked row'), {
          code: 'WORKFLOW_OUTBOX_ACK_CONFLICT'
        });
      }
      return receipt;
    });
  }

  async delete(workflowId, tenantId = null) {
    const result = await this.db.query(
      tenantId ? 'DELETE FROM workflows WHERE workflow_id=$1 AND tenant_id=$2' : 'DELETE FROM workflows WHERE workflow_id=$1',
      tenantId ? [workflowId, tenantId] : [workflowId]
    );
    return result.rowCount === 1;
  }

  async count({ tenantId = null } = {}) {
    const result = tenantId
      ? await this.db.query('SELECT COUNT(*)::int AS count FROM workflows WHERE tenant_id=$1', [tenantId])
      : await this.db.query('SELECT COUNT(*)::int AS count FROM workflows');
    return Number(result.rows[0].count);
  }
}

module.exports = PostgresWorkflowRepository;
