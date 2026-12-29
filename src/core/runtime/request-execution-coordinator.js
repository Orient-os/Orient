const { assertNoProjectReview, completeProjectRequest } = require('../execution/project-confirmation');
'use strict';

const crypto = require('crypto');
const ExecutionContext = require('../execution/execution-context');
const AgentState = require('../agent/state/agent-state');
const AppError = require('../errors/AppError');
const { resolvePersistenceRequestScope } = require('../security/persistence-principal');

function createApprovalSummary(tool, input) {
  if (tool !== 'project.execute_change') {
    return { kind: 'tool_action', tool: String(tool || 'unknown').slice(0, 120) };
  }

  const payload = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawChanges = Array.isArray(payload.changeSet?.changes)
    ? payload.changeSet.changes
    : Array.isArray(payload.proposals)
      ? payload.proposals
      : [];

  const changes = rawChanges.slice(0, 10).map(change => {
    const action = change?.action === 'update' ? 'update' : change?.action === 'create' ? 'create' : 'invalid';
    const filePath = typeof change?.path === 'string' ? change.path.slice(0, 512) : '';
    const content = typeof change?.content === 'string' ? change.content : '';
    return {
      action,
      path: filePath,
      expectedContentSha256: typeof change?.expectedContentSha256 === 'string' &&
        /^[a-f0-9]{64}$/i.test(change.expectedContentSha256)
        ? change.expectedContentSha256.toLowerCase()
        : null,
      proposedContentSha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
      contentBytes: Buffer.byteLength(content, 'utf8'),
      lineCount: content.length ? content.split(/\r?\n/).length : 0,
      proposedContent: content.slice(0, 32000),
      contentTruncated: content.length > 32000
    };
  });

  return {
    kind: 'file_change',
    changeCount: rawChanges.length,
    changes,
    reviewNotice: 'تنبيه مهم: بصمة SHA-256 للملف الحالي تتحقق من أن المقترح لم يصبح قديمًا قبل بدء التعديل، لكنها لا تقفل الملف ولا تمنع الكتابة المتزامنة من عملية أخرى. لا توجد حتى الآن آلية قفل عابرة للعمليات؛ لذلك لا تعتبر هذه البصمة ضمانًا ضد سباق الكتابة.'
  };
}

class RequestExecutionCoordinator {
  constructor({
    agentOrchestrator,
    agentExecutionCoordinator,
    recoveryCoordinator,
    persistence,
    quotaService,
    quotaPolicy,
    persistenceCoordinator,
    tenantId,
    userId,
    workspaceId,
    maxInputChars,
    approvalService = null,
    ownerSessionAuthorizer = null,
    resumeLeaseDurationMs = 30000
  }) {
    if (!agentOrchestrator) throw new TypeError('agentOrchestrator is required');
    if (!agentExecutionCoordinator) throw new TypeError('agentExecutionCoordinator is required');
    if (!recoveryCoordinator) throw new TypeError('recoveryCoordinator is required');
    if (!quotaService) throw new TypeError('quotaService is required');

    this.agentOrchestrator = agentOrchestrator;
    this.agentExecutionCoordinator = agentExecutionCoordinator;
    this.recoveryCoordinator = recoveryCoordinator;
    this.persistence = persistence;
    this.quotaService = quotaService;
    this.persistenceCoordinator = persistenceCoordinator;
    this.quotaPolicy = quotaPolicy;
    this.tenantId = tenantId || 'local';
    this.userId = userId || 'local';
    this.workspaceId = workspaceId || 'local';
    this.maxInputChars = maxInputChars;
    this.approvalService = approvalService;
    this.ownerSessionAuthorizer = ownerSessionAuthorizer;
    this.resumeLeaseDurationMs = resumeLeaseDurationMs;
  }

  planFingerprint(plan) {
    if (!plan || typeof plan !== 'object') return null;

    return JSON.stringify({
      intent: plan.intent || null,
      agentId: plan.agentId || null,
      input: plan.input ?? null,
      steps: Array.isArray(plan.steps)
        ? plan.steps.map(step => ({
            step: step.step || null,
            tool: step.tool || null,
            input: step.input ?? null,
            dependsOn: step.dependsOn ?? null
          }))
        : []
    });
  }

  validateReplannedPlan(plan, previousFingerprint) {
    if (!plan || typeof plan !== 'object') {
      return { valid: false, reason: 'لم يتم إنشاء خطة جديدة' };
    }

    const fingerprint = this.planFingerprint(plan);
    if (!fingerprint) {
      return { valid: false, reason: 'تعذر إنشاء هوية للخطة الجديدة' };
    }

    if (previousFingerprint && fingerprint === previousFingerprint) {
      return { valid: false, reason: 'الخطة الجديدة مطابقة للخطة السابقة' };
    }

    return { valid: true, fingerprint };
  }

  resolveResponseType(intent) {
    return typeof intent === 'string' && intent.startsWith('memory.')
      ? 'memory_result'
      : 'tool_result';
  }

  async isCancellationRequested(executionId, persistencePrincipal = null) {
    if (!executionId || typeof this.persistence?.executions?.findById !== 'function') return false;
    const execution = await this.persistence.executions.findById(executionId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
    return Boolean(execution?.cancellationRequested);
  }

  async reconcileCancellationAfterFailure(context, executionId, activeSnapshot = null, persistencePrincipal = null) {
    const durableExecution = typeof this.persistence?.executions?.findById === 'function'
      ? await this.persistence.executions.findById(executionId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : null;

    if (!durableExecution?.cancellationRequested && durableExecution?.status !== 'cancelled') {
      return null;
    }

    const cancellationReason = durableExecution.cancellationReason || 'Execution cancellation requested';
    const reconciledContext = activeSnapshot
      ? ExecutionContext.restore(activeSnapshot)
      : context;

    if (reconciledContext.isActive()) {
      reconciledContext.requestCancellation(cancellationReason);
      reconciledContext.cancel(cancellationReason);
    }

    const persisted = await this.persistenceCoordinator.persistExecution(reconciledContext, 'update', persistencePrincipal);
    await this.persistenceCoordinator.persistEvents(reconciledContext, persistencePrincipal);
    await this.persistenceCoordinator.checkpoint(reconciledContext, 'update', 'execution_cancelled', persistencePrincipal);

    return {
      context: reconciledContext,
      execution: persisted || durableExecution || reconciledContext.snapshot()
    };
  }

  snapshotActiveContext(context) {
    if (!context?.isActive()) return null;
    return {
      ...context.snapshot(),
      // snapshot() retains the live events array; isolate it before recovery
      // can append terminal failure events.
      events: context.events.map(event => ({
        ...event,
        data: { ...(event.data || {}) }
      }))
    };
  }

  async assertOwnerSessionContext(ownerSessionContext) {
    if (ownerSessionContext === null || ownerSessionContext === undefined) return true;
    const sessionId = ownerSessionContext && typeof ownerSessionContext.sessionId === 'string'
      ? ownerSessionContext.sessionId
      : '';
    const authorized = sessionId && typeof this.ownerSessionAuthorizer === 'function'
      ? await this.ownerSessionAuthorizer(sessionId) === true
      : false;
    if (!authorized) {
      throw new AppError('An active authenticated owner session is required', 401, 'OWNER_SESSION_REJECTED');
    }
    return true;
  }

  async execute(input, { approval = null, approvals = {}, executionId = null, ownerSessionContext = null, persistencePrincipal = null } = {}) {
    await this.assertOwnerSessionContext(ownerSessionContext);
    const requestId = crypto.randomUUID();
    const text = String(input || '').trim();

    if (!text) return { requestId, type: 'error', message: 'لم يتم إرسال طلب.' };
    if (text.length > this.maxInputChars) {
      return {
        requestId,
        type: 'error',
        code: 'INPUT_TOO_LARGE',
        message: 'حجم الطلب يتجاوز الحد المسموح.'
      };
    }

    const { tenantId, userId } = resolvePersistenceRequestScope({
      tenantId: this.tenantId,
      persistencePrincipal
    });
    this.quotaService.assertTenant(tenantId);
    this.quotaService.assertInputSize(text);

    if (executionId !== null && (typeof executionId !== 'string' || !executionId.trim() || executionId.length > 200)) {
      throw new AppError('Execution identity is invalid', 400, 'EXECUTION_ID_INVALID');
    }

    let context = new ExecutionContext({
      requestId,
      input: text,
      ...(executionId ? { executionId } : {}),
      tenantId,
      userId,
      workspaceId: this.workspaceId,
      metadata: ownerSessionContext ? { ownerSessionId: ownerSessionContext.sessionId } : {}
    });

    context.start();
    context.record('goal.created', context.goal.snapshot());
    context.metadata.tenantQuota = this.quotaPolicy.toJSON();
    context.record('request.understood', { inputLength: text.length });
    await this.persistenceCoordinator.persistExecution(context, 'insert', persistencePrincipal);

    try {
      context.transitionAgentTo(AgentState.LIFECYCLE.PLANNING);
      const orchestration = await this.agentOrchestrator.plan(text, context);
      const executionResult = await this.agentExecutionCoordinator.run({
        context,
        plan: orchestration.plan,
        validation: orchestration.validation,
        planRevision: 1,
        replans: 0,
        previousFingerprint: this.planFingerprint(orchestration.plan),
        approval,
        approvals,
        requestId,
        input: text,
        tenantId: this.tenantId,
        persistencePrincipal,
        isCancellationRequested: async () => {
          if (ownerSessionContext !== null) {
            try {
              await this.assertOwnerSessionContext(ownerSessionContext);
            } catch (_) {
              return true;
            }
          }
          return this.isCancellationRequested(context.executionId, persistencePrincipal);
        },
        cancellationReason: ownerSessionContext !== null
          ? 'Owner session is no longer active'
          : 'Execution cancellation requested'
      });

      const { plan, loopResult, replanningDecision } = executionResult;
      const activeContextSnapshot = {
        ...context.snapshot(),
        // snapshot() retains the live events array; copy it before the
        // speculative completion mutates the context.
        events: context.events.map(event => ({
          ...event,
          data: { ...(event.data || {}) }
        }))
      };
      const committedProject = await completeProjectRequest(context, this.persistenceCoordinator, persistencePrincipal);
      if (committedProject) context = committedProject;
      else context.complete();
      const persistedExecution = committedProject?.snapshot() ||
        await this.persistenceCoordinator.persistExecution(context, 'update', persistencePrincipal);

      // Some lightweight runtimes intentionally omit an execution repository.
      // Enforce divergence checks whenever durable state is available; absence
      // of a persistence adapter is not itself an outcome conflict.
      if (persistedExecution?.cancellationRequested || persistedExecution?.status === 'cancelled') {
        const cancellationReason = persistedExecution.cancellationReason || 'Execution cancellation requested';
        context = ExecutionContext.restore(activeContextSnapshot);
        context.requestCancellation(cancellationReason);
        context.cancel(cancellationReason);
        const durableCancellation = await this.persistenceCoordinator.persistExecution(context, 'update', persistencePrincipal);
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
        await this.persistenceCoordinator.checkpoint(context, 'update', 'execution_cancelled', persistencePrincipal);
        return {
          requestId,
          type: 'execution_cancelled',
          execution: durableCancellation || context.snapshot()
        };
      }

      if (persistedExecution && persistedExecution.status !== context.status) {
        throw Object.assign(new Error('Execution outcome persistence diverged from runtime state'), {
          code: 'EXECUTION_OUTCOME_DIVERGENCE'
        });
      }

      if (!committedProject) await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);

      const result = loopResult.result;
      return {
        requestId,
        type: this.resolveResponseType(plan.intent),
        query: plan.intent === 'memory.search' ? plan.input : '',
        count: result && Array.isArray(result.memories) ? result.memories.length : undefined,
        result,
        evaluation: loopResult.evaluation,
        replanning: replanningDecision.toJSON(),
        execution: context.snapshot()
      };
    } catch (error) {
      if (error?.recoveryRequired) throw error;
      if (error?.code === 'EXECUTION_CANCELLATION_REQUESTED') {
        if (context.isActive()) context.cancel(context.cancellationReason || 'Execution cancelled');
        await this.persistenceCoordinator.checkpoint(context, 'update', 'execution_cancelled', persistencePrincipal);
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
        return { requestId, type: 'execution_cancelled', execution: context.snapshot() };
      }

      if (error?.code === 'APPROVAL_REQUIRED') {
        const approvalContext = error.executionContext || {};
        if (approvalContext.tenantId !== undefined && approvalContext.tenantId !== null &&
            approvalContext.tenantId !== context.tenantId) {
          throw new AppError('Approval tenant does not match the active execution tenant', 403, 'APPROVAL_TENANT_MISMATCH');
        }
        const step = Number(approvalContext.step);
        const planRevision = Number(approvalContext.planRevision || 1);
        const tool = typeof approvalContext.tool === 'string' ? approvalContext.tool : null;
        const capability = typeof approvalContext.capability === 'string' ? approvalContext.capability : null;
        const planSha256 = typeof approvalContext.planSha256 === 'string' && /^[a-f0-9]{64}$/.test(approvalContext.planSha256)
          ? approvalContext.planSha256
          : null;
        if (!planSha256) {
          throw new AppError('Approval cannot be issued without the independently verified plan digest', 409, 'APPROVAL_PLAN_DIGEST_REQUIRED');
        }
        const tenantId = approvalContext.tenantId || context.tenantId || this.tenantId;
        const agentId = approvalContext.agentId || context.metadata?.agentId || context.plan?.agentId || 'ORIENT_RUNTIME';
        const operationId = approvalContext.operationId || null;
        const approvalSummary = createApprovalSummary(tool, approvalContext.input);

        if (Number.isInteger(step) && step > 0) {
          context.metadata.pendingStepInputs = {
            ...(context.metadata.pendingStepInputs || {}),
            [step]: { tool, operationId }
          };
        }
        context.record('approval.challenge.requested', {
          executionId: context.executionId,
          step: Number.isInteger(step) ? step : null,
          planRevision,
          operationId,
          tool,
          capability,
          summaryKind: approvalSummary.kind,
          changeCount: approvalSummary.changeCount || 0
        });
        await this.persistenceCoordinator.checkpoint(context, 'update', 'approval_required', persistencePrincipal);
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);

        if (this.approvalService?.issue && Number.isInteger(step) && step > 0 && tool && capability) {
          try {
            const issued = await this.approvalService.issue({
              executionId: context.executionId,
              step,
              tool,
              capability,
              planRevision,
              scope: { planRevision, planSha256 },
              tenantId,
              agentId,
              operationId,
              ttlMs: 5 * 60 * 1000,
              metadata: { approvalSummary },
              ...(persistencePrincipal ? { persistencePrincipal } : {})
            });
            context.record('approval.challenge.persisted', {
              executionId: context.executionId,
              step,
              planRevision,
              operationId,
              approvalId: issued.approvalId,
              tool,
              capability,
              summaryKind: approvalSummary.kind,
              changeCount: approvalSummary.changeCount || 0
            });
            error.executionContext.approvalId = issued.approvalId;
            await this.persistenceCoordinator.checkpoint(context, 'update', 'approval_issued', persistencePrincipal);
            await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
          } catch (issueError) {
            context.record('approval.challenge.issue_failed', {
              executionId: context.executionId,
              step,
              planRevision,
              code: issueError.code || 'APPROVAL_ISSUE_FAILED'
            });
            await this.persistenceCoordinator.checkpoint(context, 'update', 'approval_issue_failed', persistencePrincipal);
            await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
            throw issueError;
          }
        }
        throw error;
      }

      const activeSnapshot = this.snapshotActiveContext(context);
      const cancellationBeforeRecovery = await this.reconcileCancellationAfterFailure(
        context,
        context.executionId,
        activeSnapshot,
        persistencePrincipal
      );
      if (cancellationBeforeRecovery) {
        return {
          requestId,
          type: 'execution_cancelled',
          execution: cancellationBeforeRecovery.execution
        };
      }

      await this.recoveryCoordinator.fail({ context, error, persistencePrincipal });

      // If cancellation arrived while recovery was committing a failure, the
      // repository refuses that terminal write. Reconcile the durable intent
      // before returning the original tool error to the caller.
      const cancellationAfterRecovery = await this.reconcileCancellationAfterFailure(
        context,
        context.executionId,
        activeSnapshot,
        persistencePrincipal
      );
      if (cancellationAfterRecovery) {
        return {
          requestId,
          type: 'execution_cancelled',
          execution: cancellationAfterRecovery.execution
        };
      }
      throw error;
    }
  }


  createResumeLeaseHeartbeat(renewLease, intervalMs) {
    if (typeof renewLease !== 'function') throw new TypeError('renewLease is required');
    if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
      throw new TypeError('intervalMs must be a positive integer');
    }

    let stopped = false;
    let renewalError = null;
    let inFlight = null;

    const renewOnce = () => {
      if (renewalError) return Promise.reject(renewalError);
      if (inFlight) return inFlight;
      inFlight = Promise.resolve()
        .then(renewLease)
        .catch(error => {
          renewalError = error;
          throw error;
        })
        .finally(() => { inFlight = null; });
      return inFlight;
    };

    const timer = setInterval(() => {
      if (stopped || renewalError || inFlight) return;
      // The stored error is surfaced at the next checkpoint or when the
      // execution settles; never create an unhandled timer rejection.
      renewOnce().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();

    return {
      renew: renewOnce,
      async stop() {
        stopped = true;
        clearInterval(timer);
        if (inFlight) await inFlight.catch(() => {});
        if (renewalError) throw renewalError;
      }
    };
  }

  async matchesStartedProject(context, approvalId, persistencePrincipal) {
    if (!this.persistenceCoordinator?.projectReviewStore || persistencePrincipal?.role !== 'owner') return false;
    const step = context.steps?.at(-1);
    if (step?.tool !== 'project.execute_change' || step.status !== 'running' || !step.attemptId ||
        !step.projectReservationId || step.step !== context.currentStep ||
        context.plan?.steps?.[step.step - 1]?.tool !== step.tool) return false;
    const scope = { tenantId: this.tenantId, persistencePrincipal };
    const spent = await this.persistence.approvals.findById(approvalId, scope);
    if (spent?.used !== true || spent.decision?.status !== 'approved' || spent.approvalId !== approvalId ||
        spent.executionId !== context.executionId || spent.metadata?.operationId !== step.operationId ||
        spent.tool !== step.tool || spent.step !== step.step || spent.planRevision !== step.planRevision) return false;
    const row = await this.persistence.idempotency.findByKey(step.operationId, scope);
    return row?.id === step.projectReservationId && row.status === 'running' &&
      row.executionId === context.executionId && row.key === step.operationId &&
      row.tenantId === this.tenantId && row.operationId === step.operationId && !row.completedAt &&
      row.tool === step.tool && row.step === step.step && row.planRevision === step.planRevision;
  }

  async resume(executionId, { approval = null, approvals = {}, ownerSessionContext = null, persistencePrincipal = null } = {}) {
    await this.assertOwnerSessionContext(ownerSessionContext);
    if (!this.persistence?.checkpoints?.findLatest) {
      throw Object.assign(new Error('Durable checkpoint storage is required for resume'), {
        code: 'CHECKPOINT_STORAGE_REQUIRED'
      });
    }

    const checkpoint = await this.persistence.checkpoints.findLatest(executionId, {
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
    if (!checkpoint) {
      throw Object.assign(new Error(`No checkpoint found for execution: ${executionId}`), {
        code: 'CHECKPOINT_NOT_FOUND'
      });
    }

    assertNoProjectReview(checkpoint.snapshot);
    let context = ExecutionContext.restore(checkpoint.snapshot);
    if (persistencePrincipal && context.userId !== persistencePrincipal.ownerId) {
      throw Object.assign(new Error('Checkpoint owner does not match the authenticated persistence principal'), {
        code: 'PERSISTENCE_PRINCIPAL_MISMATCH'
      });
    }

    this.quotaService.assertTenant(context.tenantId || this.tenantId);
    this.quotaService.assertInputSize(context.input);

    if (!context.tenantId) context.tenantId = this.tenantId;
    if (!context.userId) context.userId = this.userId;
    if (!context.workspaceId) context.workspaceId = this.workspaceId;
    context.metadata = {
      ...context.metadata,
      tenantId: context.tenantId,
      userId: context.userId,
      workspaceId: context.workspaceId
    };

    if (context.tenantId !== this.tenantId) {
      throw Object.assign(new Error('Checkpoint tenant does not match runtime tenant'), {
        code: 'TENANT_CONTEXT_MISMATCH'
      });
    }

    // Reconcile a crash window where execution persistence reached a terminal
    // state before the corresponding checkpoint update. The durable execution
    // record is authoritative for terminal state; never re-run side effects.
    const durableExecution = typeof this.persistence?.executions?.findById === 'function'
      ? await this.persistence.executions.findById(executionId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) })
      : null;

    if (durableExecution?.cancellationRequested && context.isActive()) {
      context.requestCancellation(durableExecution.cancellationReason || 'Execution cancellation requested');
    }

    if (durableExecution && ['completed', 'failed', 'cancelled'].includes(durableExecution.status)) {
      // A matching terminal checkpoint is already authoritative for the
      // full snapshot. Rewriting it with a summary would discard its goal
      // and other state. Keep crash reconciliation for mismatched records.
      const matchesTerminalCheckpoint = context.isTerminal() &&
        context.status === durableExecution.status &&
        Object.entries(context.identity()).every(([field, value]) =>
          (durableExecution[field] ?? (field === 'executionVersion' ? 1 : null)) === value
        );
      let reconciled = false;
      if (!matchesTerminalCheckpoint && typeof this.persistence.checkpoints.save === 'function') {
        await this.persistence.checkpoints.save(
          durableExecution,
          { reason: 'recovery_reconciled_terminal', tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
        );
        reconciled = true;
      }

      return {
        resumed: false,
        reason: 'execution_already_terminal',
        reconciled,
        execution: durableExecution
      };
    }

    assertNoProjectReview(durableExecution);
    assertNoProjectReview(context);
    if (context.isActive()) context.resume();

    if (!context.isActive()) {
      return {
        resumed: false,
        reason: 'execution_not_resumable',
        execution: context.snapshot()
      };
    }

    const plan = context.plan;
    if (!plan || !Array.isArray(plan.steps)) {
      throw Object.assign(new Error('Checkpoint does not contain a resumable plan'), {
        code: 'CHECKPOINT_PLAN_REQUIRED'
      });
    }

    const planRevision = Number(context.metadata?.planRevision || 1);
    if (!Number.isInteger(planRevision) || planRevision < 1) {
      throw Object.assign(new Error('Checkpoint plan revision is invalid'), {
        code: 'CHECKPOINT_PLAN_REVISION_INVALID'
      });
    }

    const replans = Number(
      context.metadata?.replans || Math.max(0, planRevision - 1)
    );

    // Validate the checkpoint before acquiring a lease so malformed durable
    // state cannot strand a resume lease.
    const hasResumeLeaseStore = typeof this.persistence.checkpoints.acquireResumeLease === 'function';
    const resumeLease = hasResumeLeaseStore
      ? await this.persistence.checkpoints.acquireResumeLease(executionId, {
          tenantId: this.tenantId,
          leaseDurationMs: this.resumeLeaseDurationMs,
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        })
      : null;

    if (hasResumeLeaseStore && !resumeLease) {
      throw Object.assign(new Error('Unable to acquire a durable resume lease'), {
        code: 'CHECKPOINT_RESUME_LEASE_UNAVAILABLE'
      });
    }

    try {
      context.record('execution.resume.started', {
        checkpointId: checkpoint.checkpointId,
        sequence: checkpoint.sequence,
        planRevision
      });

      // A human approval is durable execution state, not request-local input.
      // After a real process restart the caller may not resend the approval;
      // recover the still-valid approval that was issued for this exact
      // execution/step/tool/revision before entering AgentLoop.
      const pending = context.metadata?.pendingStepInputs || {};
      const pendingSteps = Object.keys(pending)
        .map(Number)
        .filter(Number.isInteger)
        .sort((a, b) => a - b);
      const pendingStep = pendingSteps[0];
      const pendingPlanStep = pendingStep ? plan.steps[pendingStep - 1] : null;
      let durableApproval = null;

      if (approval?.approvalId) {
        durableApproval = await this.approvalService?.getApprovedForExecution?.({
          approvalId: approval.approvalId,
          executionId,
          tenantId: this.tenantId,
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        }) || null;
        // HTTP requires the original approval ID. A spent decision can only
        // identify the already-started operation. Never forward it as authority.
        if (!durableApproval && !(await this.matchesStartedProject(context, approval.approvalId, persistencePrincipal))) {
          throw Object.assign(new Error('A durable approved decision for this exact execution is required'), {
            code: 'APPROVAL_NOT_APPROVED'
          });
        }
      } else if (pendingStep && pendingPlanStep?.tool && this.approvalService?.findReusable) {
        durableApproval = await this.approvalService.findReusable({
          executionId,
          step: pendingStep,
          tool: pendingPlanStep.tool,
          planRevision,
          tenantId: this.tenantId,
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        });
        if (durableApproval) {
          context.record('approval.recovered', {
            step: pendingStep,
            planRevision,
            approvalId: durableApproval.approvalId,
            source: 'durable_approved_decision_store'
          });
        }
      }

      // A checkpoint can still show a pending approval input after the
      // approved tool step was marked running and its idempotency reservation
      // was persisted. Let AgentLoop reconcile that exact operation; it verifies
      // the tenant-scoped idempotency record before bypassing a fresh approval
      // check and fails closed if the record is missing.
      const pendingOperationAlreadyStarted = Boolean(
        pendingStep &&
        pendingPlanStep?.tool &&
        Array.isArray(context.steps) &&
        context.steps.some(persistedStep =>
          persistedStep?.status === 'running' &&
          Number(persistedStep.step) === pendingStep &&
          Number(persistedStep.planRevision || 1) === planRevision &&
          persistedStep.tool === pendingPlanStep.tool
        )
      );
      if (pendingStep && !durableApproval && !pendingOperationAlreadyStarted) {
        throw Object.assign(new Error('Execution is waiting for an explicit durable approval decision'), {
          code: 'APPROVAL_NOT_APPROVED'
        });
      }

      const approvalReference = durableApproval?.approvalId
        ? { approvalId: durableApproval.approvalId }
        : null;

      if (pendingStep && (durableApproval || pendingOperationAlreadyStarted)) {
        context.record('approval.resume.authorized', {
          step: pendingStep,
          planRevision,
          operationId: pending?.[pendingStep]?.operationId || null,
          approvalId: durableApproval?.approvalId || null,
          source: durableApproval ? 'durable_approved_decision_store' : 'started_operation_reconciliation'
        });
        // Persist the authorization transition before entering AgentLoop. This
        // prevents task reconciliation from mistaking a resumed execution for
        // one that is still waiting on the original approval challenge.
        await this.persistenceCoordinator.checkpoint(context, 'update', 'approval_resume_authorized', persistencePrincipal);
      }

      if (resumeLease?.leaseId && typeof this.persistence.checkpoints.renewResumeLease !== 'function') {
        throw Object.assign(new Error('Durable resume lease renewal is required for safe execution'), {
          code: 'CHECKPOINT_RESUME_LEASE_RENEWAL_UNSUPPORTED'
        });
      }

      const renewResumeLease = resumeLease?.leaseId
        ? async () => {
            const renewedLease = await this.persistence.checkpoints.renewResumeLease(executionId, resumeLease.leaseId, {
              tenantId: this.tenantId,
              leaseDurationMs: this.resumeLeaseDurationMs,
              ...(persistencePrincipal ? { persistencePrincipal } : {})
            });
            if (!renewedLease) {
              throw Object.assign(new Error('Execution resume lease was lost before checkpoint commit'), {
                code: 'CHECKPOINT_RESUME_LEASE_LOST'
              });
            }
          }
        : null;
      const heartbeat = renewResumeLease
        ? this.createResumeLeaseHeartbeat(renewResumeLease, Math.max(1, Math.floor(this.resumeLeaseDurationMs / 3)))
        : null;
      let executionResult;
      try {
        executionResult = await this.agentExecutionCoordinator.run({
        context,
        plan,
        validation: { valid: true, steps: plan.steps },
        planRevision,
        replans,
        previousFingerprint: this.planFingerprint(plan),
        approval: approvalReference,
        approvals,
        requestId: context.requestId,
        input: context.input,
        tenantId: this.tenantId,
        persistencePrincipal,
        agentId: context.metadata?.agentId || 'ORIENT_RUNTIME',
        resumed: true,
        renewResumeLease: heartbeat ? heartbeat.renew : null,
        isCancellationRequested: async () => {
          if (ownerSessionContext !== null) {
            try {
              await this.assertOwnerSessionContext(ownerSessionContext);
            } catch (_) {
              return true;
            }
          }
          return this.isCancellationRequested(context.executionId, persistencePrincipal);
        },
        cancellationReason: ownerSessionContext !== null
          ? 'Owner session is no longer active'
          : context.cancellationReason || 'Execution cancellation requested'
        });
      } finally {
        if (heartbeat) await heartbeat.stop();
      }

      const { loopResult, replanningDecision } = executionResult;
      const activeContextSnapshot = {
        ...context.snapshot(),
        // snapshot() retains the live events array; copy it before the
        // speculative completion mutates the context.
        events: context.events.map(event => ({
          ...event,
          data: { ...(event.data || {}) }
        }))
      };
      const committedProject = await completeProjectRequest(context, this.persistenceCoordinator, persistencePrincipal);
      if (committedProject) context = committedProject;
      else context.complete();
      const persistedExecution = committedProject?.snapshot() ||
        await this.persistenceCoordinator.persistExecution(context, 'update', persistencePrincipal);

      // A concurrent durable cancellation must remain authoritative on resume,
      // exactly as it does on first execution. Never report success when the
      // repository rejected the terminal completion write.
      if (persistedExecution?.cancellationRequested || persistedExecution?.status === 'cancelled') {
        const cancellationReason = persistedExecution.cancellationReason || 'Execution cancellation requested';
        context = ExecutionContext.restore(activeContextSnapshot);
        context.requestCancellation(cancellationReason);
        context.cancel(cancellationReason);
        const durableCancellation = await this.persistenceCoordinator.persistExecution(context, 'update', persistencePrincipal);
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
        await this.persistenceCoordinator.checkpoint(context, 'update', 'execution_cancelled', persistencePrincipal);
        if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
          await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        }
        return { resumed: false, reason: 'execution_cancelled', execution: durableCancellation || context.snapshot() };
      }

      if (persistedExecution && persistedExecution.status !== context.status) {
        throw Object.assign(new Error('Execution outcome persistence diverged from runtime state'), {
          code: 'EXECUTION_OUTCOME_DIVERGENCE'
        });
      }

      if (!committedProject) {
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
        await this.persistenceCoordinator.checkpoint(context, 'update', 'execution_completed', persistencePrincipal);
      }
      if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
        await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      }

      return {
        resumed: true,
        requestId: context.requestId,
        result: loopResult.result,
        evaluation: loopResult.evaluation,
        replanning: replanningDecision.toJSON(),
        execution: context.snapshot()
      };
    } catch (error) {
      // Preserve the last durable checkpoint if the lease was lost or the
      // result of the approval transaction cannot be confirmed.
      if (error?.confirmation === 'STATUS_UNCONFIRMED') throw error;
      if (error?.recoveryRequired ||
          error?.code === 'CHECKPOINT_RESUME_LEASE_RENEWAL_UNSUPPORTED' ||
          error?.code === 'CHECKPOINT_RESUME_LEASE_LOST' ||
          error?.code === 'APPROVAL_NOT_APPROVED' ||
          error?.code === 'APPROVAL_EXPIRED') {
        if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
          await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        }
        throw error;
      }

      if (error?.code === 'EXECUTION_CANCELLATION_REQUESTED') {
        if (context.isActive()) context.cancel(context.cancellationReason || 'Execution cancelled');
        await this.persistenceCoordinator.checkpoint(context, 'update', 'execution_cancelled', persistencePrincipal);
        await this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
        if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
          await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        }
        return { resumed: false, reason: 'execution_cancelled', execution: context.snapshot() };
      }

      const activeSnapshot = this.snapshotActiveContext(context);
      const cancellationBeforeRecovery = await this.reconcileCancellationAfterFailure(
        context,
        executionId,
        activeSnapshot,
        persistencePrincipal
      );
      if (cancellationBeforeRecovery) {
        if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
          await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        }
        return {
          resumed: false,
          reason: 'execution_cancelled',
          execution: cancellationBeforeRecovery.execution
        };
      }

      if (context.status !== 'completed') {
        await this.recoveryCoordinator.fail({
          context,
          error,
          checkpointReason: 'resume_failed',
          persistencePrincipal
        });
      }

      const cancellationAfterRecovery = await this.reconcileCancellationAfterFailure(
        context,
        executionId,
        activeSnapshot,
        persistencePrincipal
      );
      if (cancellationAfterRecovery) {
        if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
          await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        }
        return {
          resumed: false,
          reason: 'execution_cancelled',
          execution: cancellationAfterRecovery.execution
        };
      }

      if (resumeLease?.leaseId && typeof this.persistence.checkpoints.releaseResumeLease === 'function') {
        await this.persistence.checkpoints.releaseResumeLease(executionId, resumeLease.leaseId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      }
      throw error;
    }
  }
}

module.exports = RequestExecutionCoordinator;
module.exports.createApprovalSummary = createApprovalSummary;
