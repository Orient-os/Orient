const logger = require('../../logging/logger');
const crypto = require('crypto');
const { assertPrincipalTenant, assertRecordBelongsToPrincipal } = require('../../security/persistence-principal');

function isApprovalExpired(expiresAt, now) {
  const expiry = expiresAt instanceof Date
    ? expiresAt.getTime()
    : typeof expiresAt === 'string'
      ? Date.parse(expiresAt)
      : typeof expiresAt === 'number'
        ? expiresAt
        : NaN;
  return !Number.isFinite(expiry) || !Number.isFinite(now) || now >= expiry;
}

function matchesApprovalTenant(record, tenantId) {
  const primaryTenantId = record?.tenantId;
  const metadataTenantId = record?.metadata?.tenantId;

  // Conflicting tenant identities are invalid, even when no tenant filter
  // is supplied. Metadata is a legacy fallback only when the primary field
  // is absent; it must never override a conflicting primary identity.
  if (primaryTenantId && metadataTenantId && primaryTenantId !== metadataTenantId) return false;
  if (!tenantId) return true;
  if (primaryTenantId) return primaryTenantId === tenantId;
  return metadataTenantId === tenantId;
}

function publicApprovalSummary(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind === 'file_change' && Array.isArray(value.changes)) {
    return {
      kind: 'file_change',
      changeCount: Number.isInteger(value.changeCount) ? Math.max(0, Math.min(value.changeCount, 1000)) : value.changes.length,
      changes: value.changes.slice(0, 10).map(change => {
        const proposedContent = typeof change?.proposedContent === 'string' ? change.proposedContent.slice(0, 32000) : '';
        const proposedContentSha256 = typeof change?.proposedContentSha256 === 'string' &&
          /^[a-f0-9]{64}$/i.test(change.proposedContentSha256)
          ? change.proposedContentSha256.toLowerCase()
          : null;
        const contentTruncated = Boolean(change?.contentTruncated);
        const contentHashValid = !contentTruncated && Boolean(proposedContentSha256) &&
          crypto.createHash('sha256').update(proposedContent, 'utf8').digest('hex') === proposedContentSha256;
        return {
          action: ['create', 'update'].includes(change?.action) ? change.action : 'invalid',
          path: typeof change?.path === 'string' ? change.path.slice(0, 512) : '',
          expectedContentSha256: typeof change?.expectedContentSha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(change.expectedContentSha256)
            ? change.expectedContentSha256.toLowerCase()
            : null,
          proposedContentSha256,
          contentHashValid,
          contentBytes: Number.isFinite(change?.contentBytes) ? Math.max(0, Math.min(change.contentBytes, 10_000_000)) : 0,
          lineCount: Number.isFinite(change?.lineCount) ? Math.max(0, Math.min(change.lineCount, 1_000_000)) : 0,
          proposedContent,
          contentTruncated
        };
      }),
      reviewNotice: typeof value.reviewNotice === 'string' ? value.reviewNotice.slice(0, 500) : ''
    };
  }
  if (value.kind === 'tool_action') {
    return {
      kind: 'tool_action',
      tool: typeof value.tool === 'string' ? value.tool.slice(0, 120) : 'unknown'
    };
  }
  return null;
}

class ApprovalService {
  #actionAudit;

  constructor({ actionAudit = null, clock = () => Date.now(), repository = null, tenantId = null, decisionAuthorizer = null } = {}) {
    this.#actionAudit = actionAudit;
    this.clock = clock;
    this.repository = repository;
    this.tenantId = tenantId;
    this.decisionAuthorizer = decisionAuthorizer;
    this.approvals = new Map();
    this.decisionLocks = new Map();
  }

  async #recordAudit(type, approval) {
    if (!this.#actionAudit) return;
    try {
      await this.#actionAudit.record({ type, approvalId: approval.approvalId, tool: approval.tool, step: approval.step });
    } catch {
      logger.error('Approval action audit write failed', { code: 'ACTION_AUDIT_UNAVAILABLE' });
    }
  }

  async issue({
    executionId, step, tool, capability, planRevision = 1,
    scope = {}, ttlMs = 300000, metadata = {}, tenantId = this.tenantId,
    agentId = null, operationId = null, persistencePrincipal = null
  } = {}) {
    if (!executionId || !tool || !capability) throw new TypeError('executionId, tool and capability are required');
    if (!Number.isInteger(step) || step < 1) throw new TypeError('step must be a positive integer');
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('ttlMs must be positive');
    const now = this.clock();
    const value = {
      approvalId: crypto.randomUUID(), executionId: String(executionId), step, planRevision,
      tool, capability, scope: { ...scope },
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(),
      used: false, tenantId,
      ...(persistencePrincipal?.userId ? { userId: persistencePrincipal.userId } : {}),
      metadata: {
        ...metadata,
        ...(tenantId ? { tenantId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(operationId ? { operationId } : {})
      }
    };
    if (this.repository?.save) await this.repository.save(value, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
    this.approvals.set(value.approvalId, value);
    await this.#recordAudit('approval.requested', value);
    return { ...value };
  }

  async validate({
    approval, executionId, step, tool, capability, planRevision = 1,
    scope = {}, tenantId = this.tenantId, agentId = null, operationId = null, persistencePrincipal = null
  } = {}) {
    if (!approval || typeof approval !== 'object') return { allowed: false, reason: 'APPROVAL_REQUIRED' };
    const stored = this.repository?.findById
      ? await this.repository.findById(approval.approvalId, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : this.approvals.get(approval.approvalId);
    if (!stored) return { allowed: false, reason: 'APPROVAL_NOT_FOUND' };
    if (!matchesApprovalTenant(stored, tenantId)) return { allowed: false, reason: 'APPROVAL_TENANT_MISMATCH' };
    if (stored.used) return { allowed: false, reason: 'APPROVAL_ALREADY_USED' };
    if (isApprovalExpired(stored.expiresAt, this.clock())) {
      await this.#recordAudit('approval.expired', stored);
      return { allowed: false, reason: 'APPROVAL_EXPIRED' };
    }
    if (stored.executionId !== String(executionId) || stored.step !== step || stored.planRevision !== planRevision || stored.tool !== tool || stored.capability !== capability) return { allowed: false, reason: 'APPROVAL_SCOPE_MISMATCH' };
    if (agentId && stored.metadata?.agentId !== agentId) return { allowed: false, reason: 'APPROVAL_AGENT_MISMATCH' };
    if (operationId && stored.metadata?.operationId !== operationId) return { allowed: false, reason: 'APPROVAL_OPERATION_MISMATCH' };
    if (!Object.entries(stored.scope || {}).every(([key, value]) => scope[key] === value)) return { allowed: false, reason: 'APPROVAL_SCOPE_MISMATCH' };
    if (stored.decision?.status !== 'approved') return { allowed: false, reason: stored.decision?.status === 'rejected' ? 'APPROVAL_REJECTED' : 'APPROVAL_NOT_APPROVED' };
    return { allowed: true, approval: { ...stored } };
  }

  async findReusable({ executionId, step, tool, planRevision = 1, tenantId = this.tenantId, persistencePrincipal = null } = {}) {
    if (!executionId || !Number.isInteger(step) || step < 1 || !tool) return null;
    const candidates = this.repository?.findByExecution
      ? await this.repository.findByExecution({ executionId, step, tool, planRevision, tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : Array.from(this.approvals.values())
        .filter(record => record.executionId === String(executionId) && Number(record.step) === step && record.tool === tool && Number(record.planRevision || 1) === Number(planRevision))
        .sort((x, y) => Date.parse(y.issuedAt || 0) - Date.parse(x.issuedAt || 0));
    for (const candidate of candidates) {
      if (!candidate || candidate.used || candidate.decision?.status !== 'approved') continue;
      if (!matchesApprovalTenant(candidate, tenantId)) continue;
      if (isApprovalExpired(candidate.expiresAt, this.clock())) continue;
      return { ...candidate };
    }
    return null;
  }

  async listForExecution({ executionId, tenantId = this.tenantId, persistencePrincipal = null } = {}) {
    if (!executionId) return [];

    const candidates = this.repository?.findByExecution
      ? await this.repository.findByExecution({ executionId, tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : Array.from(this.approvals.values())
        .filter(record => record.executionId === String(executionId))
        .sort((a, b) => Date.parse(b.issuedAt || 0) - Date.parse(a.issuedAt || 0));

    return candidates
      .filter(record => record && matchesApprovalTenant(record, tenantId))
      .filter(record => !record.used)
      .filter(record => !isApprovalExpired(record.expiresAt, this.clock()))
      .map(record => ({
        approvalId: record.approvalId,
        executionId: record.executionId,
        step: record.step,
        tool: record.tool,
        capability: record.capability,
        scope: { ...(record.scope || {}) },
        issuedAt: record.issuedAt,
        expiresAt: record.expiresAt,
        tenantId: record.tenantId,
        ...(publicApprovalSummary(record.metadata?.approvalSummary)
          ? { summary: publicApprovalSummary(record.metadata.approvalSummary) }
          : {})
      }));
  }

  async listPending({ tenantId = this.tenantId, limit = 100, persistencePrincipal = null } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 100;
    const candidates = this.repository?.findPending
      ? await this.repository.findPending({ tenantId, limit: boundedLimit, now: this.clock(), ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : Array.from(this.approvals.values())
        .filter(record => matchesApprovalTenant(record, tenantId))
        .sort((a, b) => Date.parse(a.issuedAt || 0) - Date.parse(b.issuedAt || 0));
    return candidates
      .filter(record => record && !record.used && !record.decision)
      .filter(record => !isApprovalExpired(record.expiresAt, this.clock()))
      .filter(record => matchesApprovalTenant(record, tenantId))
      .slice(0, boundedLimit)
      .map(record => ({
        approvalId: record.approvalId,
        executionId: record.executionId,
        step: record.step,
        tool: record.tool,
        capability: record.capability,
        issuedAt: record.issuedAt,
        expiresAt: record.expiresAt,
        tenantId: record.tenantId,
        ...(publicApprovalSummary(record.metadata?.approvalSummary)
          ? { summary: publicApprovalSummary(record.metadata.approvalSummary) }
          : {})
      }));
  }

  async decide(args = {}) {
    const approvalId = args?.approvalId;
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      throw Object.assign(new TypeError('approvalId is required'), { code: 'APPROVAL_ID_REQUIRED' });
    }

    // Serialize decisions within this process. Durable repositories must still
    // enforce compare-and-set atomically across processes.
    const previous = this.decisionLocks.get(approvalId) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    this.decisionLocks.set(approvalId, tail);
    await previous;
    try {
      return await this._decideUnlocked(args);
    } finally {
      release();
      if (this.decisionLocks.get(approvalId) === tail) {
        this.decisionLocks.delete(approvalId);
      }
    }
  }

  async _decideUnlocked({ approvalId, decision, actorId, executionId, tenantId = this.tenantId, persistencePrincipal = null } = {}) {
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      throw Object.assign(new TypeError('approvalId is required'), { code: 'APPROVAL_ID_REQUIRED' });
    }
    if (!['approved', 'rejected'].includes(decision)) {
      throw Object.assign(new TypeError('decision must be approved or rejected'), { code: 'APPROVAL_DECISION_INVALID' });
    }
    if (typeof actorId !== 'string' || !actorId.trim()) {
      throw Object.assign(new TypeError('actorId is required'), { code: 'APPROVAL_ACTOR_REQUIRED' });
    }

    const stored = this.repository?.findById
      ? await this.repository.findById(approvalId, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : this.approvals.get(approvalId);
    if (!stored) {
      throw Object.assign(new Error('Approval not found'), { code: 'APPROVAL_NOT_FOUND' });
    }
    if (!matchesApprovalTenant(stored, tenantId)) {
      throw Object.assign(new Error('Approval tenant mismatch'), { code: 'APPROVAL_TENANT_MISMATCH' });
    }
    if (executionId === undefined || executionId === null || String(executionId) !== stored.executionId) {
      throw Object.assign(new Error('Approval execution does not match the requested execution'), { code: 'APPROVAL_EXECUTION_MISMATCH' });
    }
    if (typeof this.decisionAuthorizer !== 'function' ||
        await this.decisionAuthorizer({ actorId, tenantId, decision, approval: { ...stored } }) !== true) {
      throw Object.assign(new Error('Approval decision is not authorized'), { code: 'APPROVAL_DECISION_FORBIDDEN' });
    }
    if (stored.decision) {
      if (stored.decision.status === decision && stored.decision.actorId === actorId) {
        return {
          approvalId,
          executionId: stored.executionId,
          tenantId: stored.tenantId || tenantId || null,
          decision: { ...stored.decision },
          idempotent: true
        };
      }
      throw Object.assign(new Error('Approval already has a different decision'), { code: 'APPROVAL_DECISION_CONFLICT' });
    }
    if (stored.used) {
      throw Object.assign(new Error('Approval has already been consumed'), { code: 'APPROVAL_ALREADY_USED' });
    }
    if (isApprovalExpired(stored.expiresAt, this.clock())) {
      await this.#recordAudit('approval.expired', stored);
      throw Object.assign(new Error('Approval has expired'), { code: 'APPROVAL_EXPIRED' });
    }

    const decisionRecord = {
      status: decision,
      actorId,
      decidedAt: new Date(this.clock()).toISOString()
    };
    let updated;
    if (this.repository) {
      if (typeof this.repository.recordDecision !== 'function') {
        throw Object.assign(new Error('Durable approval repository does not support atomic decision recording'), {
          code: 'APPROVAL_DECISION_PERSISTENCE_UNSUPPORTED'
        });
      }
      updated = await this.repository.recordDecision(approvalId, decisionRecord, tenantId, this.clock, persistencePrincipal);
    } else {
      const current = stored.decision || null;
      if (current && (current.status !== decision || current.actorId !== actorId)) {
        throw Object.assign(new Error('Approval already has a different decision'), { code: 'APPROVAL_DECISION_CONFLICT' });
      }
      updated = current ? stored : { ...stored, decision: decisionRecord };
      this.approvals.set(approvalId, updated);
    }

    await this.#recordAudit(decision === 'approved' ? 'approval.granted' : 'approval.denied', updated);
    return {
      approvalId,
      executionId: updated.executionId,
      tenantId: updated.tenantId || tenantId || null,
      decision: { ...updated.decision },
      idempotent: Boolean(stored.decision || updated.decision?.decidedAt !== decisionRecord.decidedAt)
    };
  }

  async getDecisionForExecution({ approvalId, executionId, tenantId = this.tenantId, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    if (typeof approvalId !== 'string' || !approvalId || !executionId) return null;
    const stored = this.repository?.findById
      ? await this.repository.findById(approvalId, { tenantId: principal.tenantId, persistencePrincipal: principal })
      : this.approvals.get(approvalId);
    if (!stored || stored.executionId !== String(executionId) || !matchesApprovalTenant(stored, principal.tenantId) ||
        !assertRecordBelongsToPrincipal(stored, principal)) return null;
    return {
      approvalId: stored.approvalId,
      executionId: stored.executionId,
      tenantId: principal.tenantId,
      decision: stored.decision ? { ...stored.decision } : null,
      used: stored.used === true,
      expiresAt: stored.expiresAt
    };
  }

  async getApprovedForExecution({ approvalId, executionId, tenantId = this.tenantId, persistencePrincipal = null } = {}) {
    if (typeof approvalId !== 'string' || !approvalId || !executionId) return null;
    const stored = this.repository?.findById
      ? await this.repository.findById(approvalId, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : this.approvals.get(approvalId);
    if (!stored || stored.executionId !== String(executionId)) return null;
    if (!matchesApprovalTenant(stored, tenantId)) return null;
    if (stored.used) return null;
    if (isApprovalExpired(stored.expiresAt, this.clock())) {
      throw Object.assign(new Error('Approved decision expired or has an invalid expiry timestamp before execution resume'), {
        code: 'APPROVAL_EXPIRED',
        approvalId,
        executionId: String(executionId)
      });
    }
    if (stored.decision?.status !== 'approved') return null;
    return { ...stored };
  }

  async consume(approvalId, tenantId = this.tenantId, persistencePrincipal = null) {
    const stored = this.repository?.findById
      ? await this.repository.findById(approvalId, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : this.approvals.get(approvalId);
    if (!stored || stored.used) return false;
    if (!matchesApprovalTenant(stored, tenantId)) return false;
    if (stored.decision?.status !== 'approved') return false;
    if (isApprovalExpired(stored.expiresAt, this.clock())) return false;
    const usedAt = new Date(this.clock()).toISOString();
    if (this.repository?.consume) {
      const consumed = await this.repository.consume(approvalId, usedAt, tenantId, { ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      if (!consumed) return false;
    }
    stored.used = true;
    stored.usedAt = usedAt;
    this.approvals.set(approvalId, stored);
    return true;
  }
}

module.exports = ApprovalService;
