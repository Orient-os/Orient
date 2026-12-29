const { projectOutcomeFields, ownerProjectOutcome } = require('../../core/runtime/project-outcome-projection');
const AppError = require('../../core/errors/AppError');
const { resolvePersistenceRequestScope } = require('../../core/security/persistence-principal');
const {
  finalAnswerOperationId,
  normalizeFinalAnswer,
  sanitizeAnswerEvidence,
  buildFinalAnswerMessages,
  validateFinalAnswerText
} = require('./final-answer-common');

function unsupportedGoalError() {
  return new AppError('No available tool can handle this task with the current settings.', 422, 'TASK_GOAL_UNSUPPORTED');
}

function isApprovalPendingExecution(execution) {
  const pendingSteps = execution?.metadata?.pendingStepInputs;
  if (!pendingSteps || typeof pendingSteps !== 'object' || Array.isArray(pendingSteps)) return false;

  const events = Array.isArray(execution?.events) ? execution.events : [];
  const stepNumbers = Object.keys(pendingSteps)
    .map(Number)
    .filter(step => Number.isInteger(step) && step > 0)
    .sort((a, b) => a - b);

  for (const pendingStep of stepNumbers) {
    const pendingInput = pendingSteps[pendingStep];
    const planRevision = Number(execution?.metadata?.planRevision || 1);
    const challengeIndex = events.findLastIndex(event =>
      event?.type === 'approval.challenge.persisted' &&
      Number(event.data?.step) === pendingStep &&
      Number(event.data?.planRevision || 1) === planRevision &&
      (event.data?.operationId || null) === (pendingInput?.operationId || null)
    );
    if (challengeIndex < 0) continue;

    const authorizationIndex = events.findLastIndex(event =>
      event?.type === 'approval.resume.authorized' &&
      Number(event.data?.step) === pendingStep &&
      Number(event.data?.planRevision || 1) === planRevision &&
      (event.data?.operationId || null) === (pendingInput?.operationId || null)
    );
    if (challengeIndex > authorizationIndex) return execution?.status === 'running';
  }

  return false;
}

function isTaskCreationSettled(execution, approvalPending = false) {
  return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(
    String(execution?.status || '').toLowerCase()
  ) || approvalPending;
}

function assertTaskExecutionIdentity(execution, executionId, tenantId, persistencePrincipal = null) {
  const persistedTenantId = execution?.tenantId || execution?.metadata?.tenantId;
  const persistedOwnerId = execution?.userId || execution?.metadata?.userId;
  if (!execution || execution.executionId !== executionId ||
      (tenantId !== 'local' && persistedTenantId !== tenantId) ||
      (tenantId === 'local' && persistedTenantId && persistedTenantId !== 'local') ||
      persistedOwnerId !== persistencePrincipal.userId) {
    throw new AppError(
      'Persisted execution identity, tenant, or owner does not match the idempotency reservation',
      502,
      'TASK_EXECUTION_ID_MISMATCH'
    );
  }
}

function taskSummary(execution, approvalPending = false, persistencePrincipal = null) {
  const awaitingApproval = execution.status === 'awaiting_approval' || approvalPending;
  return {
    ...projectOutcomeFields(execution.metadata?.projectOutcome, execution.status, persistencePrincipal),
    id: execution.executionId,
    status: awaitingApproval ? 'awaiting_approval' : execution.status,
    currentStep: execution.currentStep ?? null,
    createdAt: execution.startedAt || null,
    updatedAt: execution.updatedAt || null,
    completedAt: execution.completedAt || null,
    cancellationRequested: Boolean(execution.cancellationRequested),
    agentLifecycle: execution.agentLifecycle || null,
    version: 1
  };
}

async function completeTaskFromExecution(service, repository, key, executionId, tenantId, persistencePrincipal, replayed) {
  const execution = await service.findTaskExecutionRecord(executionId, { tenantId, persistencePrincipal });
  assertTaskExecutionIdentity(execution, executionId, tenantId, persistencePrincipal);
  const executionStatus = String(execution?.status || '').toLowerCase();
  const errors = execution.agentState?.errors;
  if (executionStatus === 'failed' && execution.currentStep === 0 && Array.isArray(errors) &&
      errors.at(-1)?.code === 'TASK_GOAL_UNSUPPORTED') {
    const rejection = unsupportedGoalError();
    await repository.fail(key, { code: rejection.code, message: rejection.message }, {
      tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
    throw rejection;
  }
  // The durable execution state wins over the transient APPROVAL_REQUIRED
  // signal: approval may be resolved (or the execution cancelled/failed)
  // before the task-creation response is committed.
  const isPendingApproval = executionStatus === 'awaiting_approval' ||
    (executionStatus === 'running' && isApprovalPendingExecution(execution));
  if (!isTaskCreationSettled(execution, isPendingApproval)) {
    throw new AppError(
      'التنفيذ المحجوز ما زال جاريًا؛ سيظل سجل منع التكرار قابلًا للمصالحة ولن يُعاد تشغيله',
      409,
      'TASK_EXECUTION_IN_PROGRESS'
    );
  }
  const task = taskSummary(execution, isPendingApproval, persistencePrincipal);
  await repository.complete(key, task, {
    tenantId,
    ...(persistencePrincipal ? { persistencePrincipal } : {})
  });
  return { task, replayed };
}


class AgentService {
  constructor(runtime) {
    this.runtime = runtime;
    this.finalAnswerStreams = new Map();
    this.finalAnswerStreamAdmissions = new Set();
  }

  async assertOwnerPersistenceContext(ownerSessionContext = null, persistencePrincipal = null) {
    if (ownerSessionContext !== null) {
      if (typeof this.runtime.assertOwnerSessionContext !== 'function') {
        throw new AppError('An active authenticated owner session is required', 401, 'OWNER_SESSION_REJECTED');
      }
      await this.runtime.assertOwnerSessionContext(ownerSessionContext);
    }

    const scope = resolvePersistenceRequestScope({ tenantId: this.runtime.tenantId, persistencePrincipal });
    if (ownerSessionContext !== null && (persistencePrincipal.role !== 'owner' ||
        persistencePrincipal.sessionId !== ownerSessionContext.sessionId ||
        scope.userId !== this.runtime.userId)) {
      throw new AppError('Persistence principal does not match the authenticated task context', 403, 'PERSISTENCE_PRINCIPAL_MISMATCH');
    }
    return scope;
  }

  async startTask({ goal, idempotencyKey, ownerSessionContext = null, persistencePrincipal = null } = {}) {
    const clean = typeof goal === 'string' ? goal.trim() : '';
    if (!clean) {
      throw new AppError('الهدف مطلوب', 400, 'TASK_GOAL_REQUIRED');
    }
    if (clean.length > 5000) {
      throw new AppError('الهدف طويل جدًا', 400, 'AGENT_INPUT_TOO_LONG');
    }
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      throw new AppError('مفتاح منع التكرار غير صالح', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    }

    const { tenantId, userId } = await this.assertOwnerPersistenceContext(ownerSessionContext, persistencePrincipal);

    const repository = this.runtime.persistence?.idempotency;
    if (!repository || typeof repository.begin !== 'function' ||
        typeof repository.findByKey !== 'function' || typeof repository.complete !== 'function' ||
        typeof repository.fail !== 'function') {
      throw new AppError('Durable task idempotency storage is required', 503, 'TASK_IDEMPOTENCY_STORAGE_REQUIRED');
    }

    const crypto = require('node:crypto');
    const digest = crypto.createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
    const ownerScopeDigest = crypto.createHash('sha256')
      .update(JSON.stringify([tenantId, userId, digest]), 'utf8')
      .digest('hex');
    const requestDigest = crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
    const operationId = 'api-v1-task-create:' + tenantId + ':' + ownerScopeDigest;
    const legacyOperationId = 'api-v1-task-create:' + tenantId + ':' + digest;
    if (legacyOperationId !== operationId) {
      const legacyRecord = await repository.findByKey(legacyOperationId, {
        tenantId,
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      });
      if (legacyRecord) {
        throw new AppError(
          'يوجد سجل منع تكرار قديم لا يمكن ربطه بأمان بهوية مالك وتنفيذ محددين',
          409,
          'TASK_LEGACY_IDEMPOTENCY_KEY_UNRESOLVED'
        );
      }
    }
    const reservedExecutionId = crypto.randomUUID();
    const begun = await repository.begin({
      executionId: reservedExecutionId,
      step: 1,
      tool: 'api.v1.tasks.create:' + requestDigest,
      planRevision: 1,
      operationId,
      tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });

    if (!begun.created && begun.record?.tool !== 'api.v1.tasks.create:' + requestDigest) {
      throw new AppError('لا يمكن إعادة استخدام مفتاح منع التكرار لطلب مختلف', 409, 'IDEMPOTENCY_KEY_REUSED');
    }
    if (!begun.created && begun.record?.status === 'completed' && begun.record.result) {
      const task = begun.record.result;
      const replayExecutionId = task?.id || begun.record.executionId;
      let runPromise;
      const run = () => {
        if (!runPromise) runPromise = Promise.resolve({ task, replayed: true });
        return runPromise;
      };
      return { executionId: replayExecutionId, replayed: true, run };
    }
    if (!begun.created && begun.record?.status === 'failed' &&
        begun.record.error?.code === 'TASK_GOAL_UNSUPPORTED') {
      throw unsupportedGoalError();
    }
    if (!begun.created && begun.record?.status !== 'running') {
      throw new AppError('سجل منع التكرار وصل إلى حالة نهائية ولا يمكن إعادة تشغيله', 409, 'IDEMPOTENCY_KEY_CONFLICT');
    }

    const executionId = begun.record?.executionId;
    if (typeof executionId !== 'string' || !executionId.trim()) {
      throw new AppError('سجل منع التكرار لا يحتوي على هوية تنفيذ موثوقة', 503, 'TASK_EXECUTION_ID_MISSING');
    }

    if (begun.created && executionId !== reservedExecutionId) {
      throw new AppError('حجز منع التكرار لم يحتفظ بهوية التنفيذ الأصلية', 502, 'TASK_EXECUTION_ID_MISMATCH');
    }

    const replayed = !begun.created;
    if (replayed) {
      let persistedExecution = null;
      try {
        persistedExecution = await this.findTaskExecutionRecord(executionId, { tenantId, persistencePrincipal });
      } catch (error) {
        if (error?.code !== 'EXECUTION_NOT_FOUND') {
          throw new AppError(
            'تعذرت مصالحة التنفيذ المحجوز بأمان؛ لم تتم إعادة تشغيله',
            503,
            'TASK_EXECUTION_RECONCILIATION_REQUIRED'
          );
        }
      }
      if (persistedExecution) {
        assertTaskExecutionIdentity(persistedExecution, executionId, tenantId, persistencePrincipal);
        const completed = await completeTaskFromExecution(
          this, repository, begun.key, executionId, tenantId, persistencePrincipal, true
        );
        let runPromise;
        const run = () => {
          if (!runPromise) runPromise = Promise.resolve(completed);
          return runPromise;
        };
        return { executionId, replayed: true, run };
      }
    }

    let runPromise;
    const run = () => {
      if (!runPromise) {
        runPromise = (async () => {
          let result;
          try {
            result = await this.execute(clean, { executionId, ownerSessionContext, persistencePrincipal });
          } catch (error) {
            const approvalExecutionId = error?.code === 'APPROVAL_REQUIRED'
              ? error.executionContext?.executionId
              : null;
            if (typeof approvalExecutionId === 'string' && approvalExecutionId) {
              if (approvalExecutionId !== executionId) {
                throw new AppError('هوية التنفيذ المعلقة لا تطابق الهوية المحجوزة', 409, 'TASK_EXECUTION_ID_MISMATCH');
              }
              result = { execution: { executionId: approvalExecutionId }, awaitingApproval: true };
            } else {
              const projectOutcome = ownerProjectOutcome(error?.projectOutcome, 'failed', persistencePrincipal);
              if (error instanceof AppError && error.executionId === executionId && projectOutcome &&
                  ((error.code === 'PROJECT_EXECUTION_ROLLED_BACK' && projectOutcome.kind === 'rolled_back') ||
                   (error.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && projectOutcome.kind === 'unknown'))) {
                const execution = await this.findTaskExecutionRecord(executionId, { tenantId, persistencePrincipal });
                assertTaskExecutionIdentity(execution, executionId, tenantId, persistencePrincipal);
                const durableOutcome = ownerProjectOutcome(execution.metadata?.projectOutcome, execution.status, persistencePrincipal);
                if (durableOutcome && JSON.stringify(durableOutcome) === JSON.stringify(projectOutcome)) {
                  // Creation succeeded durably, but the task failed. Preserve the
                  // existing task ID and terminal creation result for safe replay.
                  return completeTaskFromExecution(this, repository, begun.key, executionId, tenantId, persistencePrincipal, replayed);
                }
              }
              if (error?.executionAdmission === 'rejected' ||
                  (error instanceof AppError && error.statusCode === 422 && error.code === 'TASK_GOAL_UNSUPPORTED')) {
                try {
                  await repository.fail(begun.key, {
                    code: error?.code || 'TASK_CREATION_REJECTED',
                    message: error?.message || 'Task creation was rejected before admission'
                  }, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
                } catch (_) {
                  // A failed terminal write leaves the reservation blocked, never replayable.
                }
              }
              throw error;
            }
          }

          if (result?.executionAdmission === 'rejected') {
            const rejection = new AppError(
              result.message || 'Runtime rejected the task before durable admission',
              400,
              result.code || 'TASK_ADMISSION_REJECTED'
            );
            rejection.executionAdmission = 'rejected';
            try {
              await repository.fail(begun.key, {
                code: rejection.code,
                message: rejection.message
              }, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
            } catch (_) {
              // A failed terminal write leaves the reservation blocked, never replayable.
            }
            throw rejection;
          }

          const returnedExecutionId = result?.execution?.executionId || result?.executionId;
          if (typeof returnedExecutionId !== 'string' || !returnedExecutionId) {
            throw new AppError('لم يُرجع Runtime معرّف مهمة قابلًا للتحقق', 502, 'TASK_EXECUTION_ID_MISSING');
          }
          if (returnedExecutionId !== executionId) {
            throw new AppError('Runtime أنشأ تنفيذًا بهوية مختلفة عن الهوية المحجوزة', 409, 'TASK_EXECUTION_ID_MISMATCH');
          }

          return completeTaskFromExecution(
            this, repository, begun.key, executionId, tenantId, persistencePrincipal, replayed
          );
        })();
      }
      return runPromise;
    };

    return { executionId, replayed, run };
  }

  async createTask(args = {}) {
    const started = await this.startTask(args);
    return await started.run();
  }


  async findTaskExecutionRecord(executionId, { tenantId, persistencePrincipal = null } = {}) {
    const executions = this.runtime.persistence?.executions;
    if (typeof executions?.findById === 'function') {
      return executions.findById(executionId, {
        tenantId,
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      });
    }
    return this.getExecutionStatus(executionId, { persistencePrincipal });
  }

  async prepareFinalAnswer(executionId, persistencePrincipal = null) {
    const { tenantId } = resolvePersistenceRequestScope({ tenantId: this.runtime.tenantId, persistencePrincipal });
    const status = await this.getExecutionStatus(executionId, { persistencePrincipal });
    if (status?.status !== 'completed') {
      return { state: 'pending', executionStatus: status?.status ?? null };
    }

    const persistence = this.runtime.persistence;
    const repository = persistence?.idempotency;
    const executions = persistence?.executions;
    if (!repository || typeof repository.begin !== 'function' ||
        typeof repository.complete !== 'function' ||
        typeof repository.findByKey !== 'function' ||
        !executions || typeof executions.findById !== 'function') {
      return { state: 'unavailable' };
    }

    const operationId = finalAnswerOperationId(tenantId, executionId);
    const options = { tenantId, persistencePrincipal };
    const existing = await repository.findByKey(operationId, options);
    if (existing?.status === 'completed') {
      return { state: 'completed', answer: normalizeFinalAnswer(existing.result), record: existing };
    }
    if (existing) {
      return {
        state: existing.status === 'failed' ? 'unavailable' : 'pending',
        record: existing,
        executionStatus: status.status
      };
    }

    const begun = await repository.begin({
      executionId,
      step: 1,
      tool: 'api.v1.final-answer.generate',
      planRevision: 1,
      operationId,
      tenantId,
      persistencePrincipal
    });
    if (!begun.created) {
      if (begun.record?.status === 'completed') {
        return { state: 'completed', answer: normalizeFinalAnswer(begun.record.result), record: begun.record };
      }
      return {
        state: begun.record?.status === 'failed' ? 'unavailable' : 'pending',
        record: begun.record,
        executionStatus: status.status
      };
    }
    return { state: 'leader', begun, repository, executions, tenantId, options };
  }

  async *streamFinalAnswer(executionId, { persistencePrincipal = null, signal = null } = {}) {
    const tenantId = this.runtime.tenantId || 'local';
    const ownerId = persistencePrincipal?.ownerId || null;
    // Owner scope prevents a principal-less or different-owner caller from
    // attaching to an already-authorized in-process stream.
    const key = JSON.stringify([tenantId, executionId, ownerId]);
    const activeStream = this.finalAnswerStreams.get(key);
    const ownsAdmission = !activeStream && !this.finalAnswerStreamAdmissions.has(key);
    if (ownsAdmission &&
        this.finalAnswerStreams.size + this.finalAnswerStreamAdmissions.size >= 100) {
      yield { type: 'unavailable' };
      return;
    }
    if (ownsAdmission) this.finalAnswerStreamAdmissions.add(key);

    // Every caller, including an in-process follower, must pass the durable
    // execution-state and principal-scoped reservation checks before subscribing.
    let prepared;
    try {
      prepared = await this.prepareFinalAnswer(executionId, persistencePrincipal);
    } catch (error) {
      if (ownsAdmission) this.finalAnswerStreamAdmissions.delete(key);
      throw error;
    }
    if (signal?.aborted) {
      if (ownsAdmission) this.finalAnswerStreamAdmissions.delete(key);
      return;
    }
    if (prepared.state === 'pending' && prepared.executionStatus === 'completed' &&
        this.finalAnswerStreams.has(key)) {
      prepared = { state: 'active' };
    }
    // Another concurrent caller may have won the reservation and installed
    // the stream while this caller was awaiting the durable checks.
    if (this.finalAnswerStreams.has(key)) this.finalAnswerStreamAdmissions.delete(key);
    if (prepared.state === 'completed') {
      if (ownsAdmission) this.finalAnswerStreamAdmissions.delete(key);
      const answer = prepared.answer;
      if (answer.status === 'available') yield { type: 'final', text: answer.text };
      else yield { type: answer.status === 'pending' ? 'pending' : 'unavailable' };
      return;
    }
    if (prepared.state !== 'leader' && prepared.state !== 'active') {
      if (ownsAdmission) this.finalAnswerStreamAdmissions.delete(key);
      yield { type: prepared.state };
      return;
    }

    let stream = this.finalAnswerStreams.get(key);
    let leader = false;
    if (!stream) {
      if (this.finalAnswerStreams.size >= 100) {
        if (ownsAdmission) this.finalAnswerStreamAdmissions.delete(key);
        // This is a defensive invariant check; admissions should make it unreachable.
        // prepareFinalAnswer already created a durable running reservation.
        // Close it as unavailable rather than orphaning it in running state.
        let completionTimeout;
        const timeoutMs = Number.isSafeInteger(this.runtime.finalAnswerStreamTimeoutMs) &&
          this.runtime.finalAnswerStreamTimeoutMs > 0
          ? this.runtime.finalAnswerStreamTimeoutMs : 30000;
        try {
          await Promise.race([
            prepared.repository.complete(prepared.begun.key, {
              text: null,
              status: 'unavailable'
            }, prepared.options),
            new Promise(resolve => {
              completionTimeout = setTimeout(() => resolve(null), timeoutMs);
            })
          ]);
        } catch (_) {
          // A failed terminal write remains fail-closed; never start a provider.
        } finally {
          if (completionTimeout) clearTimeout(completionTimeout);
        }
        yield { type: 'unavailable' };
        return;
      }
      stream = { buffer: '', subscribers: new Set(), done: false, terminal: null, followers: 0 };
      this.finalAnswerStreams.set(key, stream);
      this.finalAnswerStreamAdmissions.delete(key);
      leader = true;
    } else if (stream.followers >= 20) {
      yield { type: 'unavailable' };
      return;
    }

    const subscriber = { queue: [], waiters: [], closed: false, detached: false };
    const detachSubscriber = () => {
      if (subscriber.detached) return;
      subscriber.detached = true;
      stream.subscribers.delete(subscriber);
      if (!leader && stream.followers > 0) stream.followers -= 1;
    };
    const abortSubscriber = () => {
      if (subscriber.closed) return;
      subscriber.closed = true;
      subscriber.queue.length = 0;
      subscriber.waiters.splice(0).forEach(resolve => resolve({ done: true }));
      detachSubscriber();
    };
    const push = (frame) => {
      if (subscriber.closed) return;
      const waiter = subscriber.waiters.shift();
      if (waiter) waiter({ value: frame, done: false });
      else subscriber.queue.push(frame);
    };
    const publish = (frame) => {
      for (const target of [...stream.subscribers]) {
        if (target.closed) continue;
        const waiter = target.waiters.shift();
        if (waiter) waiter({ value: frame, done: false });
        else target.queue.push(frame);
      }
    };
    if (leader) {
      stream.followers = 0;
    } else {
      stream.followers += 1;
      if (stream.buffer) push({ type: 'delta', text: stream.buffer });
    }
    stream.subscribers.add(subscriber);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', abortSubscriber, { once: true });
      if (signal.aborted) abortSubscriber();
    }

    if (leader) {
      const background = async () => {
        const controller = new AbortController();
        let timeout;
        let answer = { text: null, status: 'unavailable' };
        let terminal = { type: 'unavailable' };
        try {
          const execution = await prepared.executions.findById(executionId, prepared.options);
          if (!execution || execution.status !== 'completed') {
            answer = { text: null, status: 'unavailable' };
          } else {
            const goal = typeof execution.input === 'string' ? execution.input.slice(0, 5000) : '';
            if (goal) {
              const evidence = sanitizeAnswerEvidence(execution.result);
              const request = {
                requiredCapabilities: ['text-generation'],
                preferredLocality: 'local',
                preferredCostClass: 'free',
                messages: buildFinalAnswerMessages(goal, execution.status, evidence),
                signal: controller.signal
              };
              const timeoutMs = Number.isSafeInteger(this.runtime.finalAnswerStreamTimeoutMs) &&
                this.runtime.finalAnswerStreamTimeoutMs > 0
                ? this.runtime.finalAnswerStreamTimeoutMs : 30000;
              const timedOut = new Promise((_, reject) => {
                timeout = setTimeout(() => {
                  controller.abort();
                  reject(Object.assign(new Error('Final answer stream timed out'), { code: 'FINAL_ANSWER_STREAM_TIMEOUT' }));
                }, timeoutMs);
              });
              const consume = async () => {
                let text = '';
                try {
                  for await (const item of this.runtime.agentOrchestrator.completeModelStream(request, { executionId })) {
                    if (controller.signal.aborted) {
                      throw Object.assign(new Error('Final answer stream was aborted'), { code: 'FINAL_ANSWER_STREAM_ABORTED' });
                    }
                    if (item?.type !== 'delta' || typeof item.text !== 'string' || !item.text) continue;
                    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(item.text) ||
                        text.length + item.text.length > 12000) {
                      controller.abort();
                      throw Object.assign(new Error('Invalid final answer stream'), { code: 'FINAL_ANSWER_STREAM_INVALID' });
                    }
                    text += item.text;
                    stream.buffer = text;
                    publish({ type: 'delta', text: item.text });
                  }
                } catch (error) {
                  if (error?.code !== 'MODEL_STREAM_UNAVAILABLE' || controller.signal.aborted) throw error;
                  // Once any delta has reached clients, a full-answer fallback
                  // would duplicate the already-visible prefix. Fail closed instead.
                  if (text.length > 0) throw error;
                  const fallback = await this.runtime.agentOrchestrator.completeModel(request);
                  if (controller.signal.aborted) {
                    throw Object.assign(new Error('Final answer fallback was aborted'), { code: 'FINAL_ANSWER_STREAM_ABORTED' });
                  }
                  const fallbackText = validateFinalAnswerText(fallback?.text);
                  if (fallbackText === null) return null;
                  text = fallbackText;
                  stream.buffer = text;
                  publish({ type: 'delta', text });
                }
                return validateFinalAnswerText(text);
              };
              const text = await Promise.race([consume(), timedOut]);
              if (text !== null) answer = { text, status: 'available' };
            }
          }
        } catch (_) {
          controller.abort();
          answer = { text: null, status: 'unavailable' };
        } finally {
          if (timeout) clearTimeout(timeout);
        }

        let completionTimeout;
        const completionTimeoutMs = Number.isSafeInteger(this.runtime.finalAnswerStreamTimeoutMs) &&
          this.runtime.finalAnswerStreamTimeoutMs > 0
          ? this.runtime.finalAnswerStreamTimeoutMs : 30000;
        try {
          const completion = await Promise.race([
            prepared.repository.complete(prepared.begun.key, answer, prepared.options)
              .then(saved => ({ saved })),
            new Promise(resolve => {
              completionTimeout = setTimeout(() => resolve({ timedOut: true }), completionTimeoutMs);
            })
          ]);
          if (!completion.timedOut && completion.saved?.status === 'completed') {
            const normalized = normalizeFinalAnswer(completion.saved.result);
            terminal = normalized.status === 'available'
              ? { type: 'final', text: normalized.text }
              : { type: normalized.status === 'pending' ? 'pending' : 'unavailable' };
          } else {
            terminal = { type: 'pending' };
          }
        } catch (_) {
          terminal = { type: 'pending' };
        } finally {
          if (completionTimeout) clearTimeout(completionTimeout);
          // Always release the in-process slot, including a stalled DB write.
          stream.terminal = terminal;
          stream.done = true;
          publish(terminal);
          if (this.finalAnswerStreams.get(key) === stream) this.finalAnswerStreams.delete(key);
        }
      };
      // The producer is deliberately detached from the consumer's iterator lifecycle.
      background().catch(() => {
        stream.done = true;
        stream.terminal = { type: 'pending' };
        publish(stream.terminal);
        if (this.finalAnswerStreams.get(key) === stream) this.finalAnswerStreams.delete(key);
      });
    }

    try {
      while (true) {
        if (subscriber.closed || signal?.aborted) return;
        if (subscriber.queue.length) {
          const frame = subscriber.queue.shift();
          if (frame.type === 'final' || frame.type === 'pending' || frame.type === 'unavailable') return yield frame;
          yield frame;
          continue;
        }
        if (stream.done) {
          if (stream.terminal) yield stream.terminal;
          return;
        }
        const next = await new Promise(resolve => subscriber.waiters.push(resolve));
        if (next.done) return;
        if (next.value.type === 'final' || next.value.type === 'pending' || next.value.type === 'unavailable') {
          yield next.value;
          return;
        }
        yield next.value;
      }
    } finally {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', abortSubscriber);
      }
      subscriber.closed = true;
      subscriber.queue.length = 0;
      subscriber.waiters.splice(0).forEach(resolve => resolve({ done: true }));
      detachSubscriber();
    }
  }

  async getFinalAnswer(executionId, { persistencePrincipal = null } = {}) {
    const prepared = await this.prepareFinalAnswer(executionId, persistencePrincipal);
    if (prepared.state === 'completed') return prepared.answer;
    if (prepared.state !== 'leader') return { text: null, status: prepared.state };
    const { repository, executions, tenantId, begun } = prepared;

    let answer = { text: null, status: 'unavailable' };
    try {
      const execution = await executions.findById(executionId, { tenantId, persistencePrincipal });
      if (!execution || execution.status !== 'completed') {
        answer = { text: null, status: 'unavailable' };
      } else {
        const goal = typeof execution.input === 'string' ? execution.input.slice(0, 5000) : '';
        const evidence = sanitizeAnswerEvidence(execution.result);
        if (goal) {
          const result = await this.runtime.agentOrchestrator.completeModel({
            requiredCapabilities: ['text-generation'],
            preferredLocality: 'local',
            preferredCostClass: 'free',
            messages: buildFinalAnswerMessages(goal, execution.status, evidence)
          });
          const text = validateFinalAnswerText(result?.text);
          if (text !== null) answer = { text, status: 'available' };
        }
      }
    } catch (_) {
      answer = { text: null, status: 'unavailable' };
    }

    try {
      const saved = await repository.complete(begun.key, answer, { tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      if (saved?.status === 'completed') return normalizeFinalAnswer(saved.result);
    } catch (_) {
      // Do not return an unpersisted answer: the next poll must not regenerate it silently.
    }
    return { text: null, status: 'pending' };
  }

  assertOwnerSessionContext(ownerSessionContext) {
    if (typeof this.runtime.assertOwnerSessionContext !== 'function') {
      throw new AppError('An active authenticated owner session is required', 401, 'OWNER_SESSION_REJECTED');
    }
    return this.runtime.assertOwnerSessionContext(ownerSessionContext);
  }

  async execute(input, options = {}) {
    const clean = String(input || '').trim();

    if (!clean) {
      throw new AppError(
        'الطلب مطلوب',
        400,
        'AGENT_INPUT_REQUIRED'
      );
    }

    if (clean.length > 5000) {
      throw new AppError(
        'الطلب طويل جدًا',
        400,
        'AGENT_INPUT_TOO_LONG'
      );
    }

    await this.assertOwnerPersistenceContext(
      options.ownerSessionContext ?? null,
      options.persistencePrincipal ?? null
    );
    return this.runtime.execute(clean, options);
  }

  listExecutionSummaries(options = {}) {
    return this.runtime.listExecutionSummaries(options);
  }

  listPendingApprovals(options = {}) {
    return this.runtime.listPendingApprovals(options);
  }

  getDecisionForExecution(options) {
    return this.runtime.getDecisionForExecution(options);
  }

  decideApproval(options = {}) {
    return this.runtime.decideApproval(options);
  }

  getExecutionEvents(executionId, options = {}) {
    return this.runtime.getExecutionEvents(executionId, options);
  }

  async subscribeProgress(executionId, { persistencePrincipal = null, onProgress } = {}) {
    if (typeof onProgress !== 'function') {
      throw new TypeError('onProgress must be a function');
    }
    const status = await this.getExecutionStatus(executionId, { persistencePrincipal });
    if (!status || status.executionId !== executionId) {
      throw Object.assign(new Error('Execution not found'), {
        statusCode: 404,
        code: 'EXECUTION_NOT_FOUND'
      });
    }
    const hub = this.runtime.progressHub;
    if (!hub || typeof hub.subscribe !== 'function') return () => {};
    return hub.subscribe({
      tenantId: this.runtime.tenantId || 'local',
      executionId
    }, onProgress);
  }

  getExecutionStatus(executionId, options = {}) {
    return this.runtime.getExecutionStatus(executionId, options);
  }

  getExecutionApprovals(executionId, options = {}) {
    return this.runtime.getExecutionApprovals(executionId, options);
  }

  // Only trusted, request-scoped dependencies. No default evidence store.
  get projectReviewActions() {
    const { persistence, projectReviewFactory } = this.runtime;
    if (typeof projectReviewFactory !== 'function' || persistence?.health?.().adapter !== 'sqlite') return {};
    const bind = (id, scope, review) => projectReviewFactory({
      id, principal: scope.persistencePrincipal, review
    });
    return {
      resolve: (id, scope, review) => bind(id, scope, review)(),
      readResolution: (id, scope, review) => bind(id, scope, review).read()
    };
  }

  get projectReviewReader() {
    const { projectReviewStore, persistence } = this.runtime;
    if (!projectReviewStore) return null;
    return (id, options) => projectReviewStore.read(persistence, id, options);
  }

  resumeExecution(executionId, options = {}, ownerSessionContext = null, persistencePrincipal = null) {
    return this.runtime.resume(executionId, options, ownerSessionContext, persistencePrincipal);
  }

  cancelExecution(executionId, options = {}) {
    return this.runtime.cancelExecution(executionId, options);
  }
}

module.exports = AgentService;
