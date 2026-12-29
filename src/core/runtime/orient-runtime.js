const { reviewStep, uncertain } = require('../execution/project-confirmation');

function confirmedReview(runtime, execution, persistencePrincipal) {
  if (execution.status !== 'needs_review' && execution.reviewVersion === undefined) {
    return projectReviewFields(reviewStep(execution)?.projectReview, execution.status, persistencePrincipal);
  }
  try {
    const pair = runtime.projectReviewStore.read(runtime.persistence, execution.executionId,
      { tenantId: runtime.tenantId, persistencePrincipal });
    const saved = require('../execution/project-review-v2').confirmReview(pair);
    if (execution.status !== saved.status) throw uncertain();
    return projectReviewFields(saved.steps.at(-1).projectReview, saved.status, persistencePrincipal);
  } catch (error) { throw uncertain(error); }
}

const { projectReviewFields, projectOutcomeFields } = require('./project-outcome-projection');
const version = require('../version');
const AppError = require('../errors/AppError');
const PersistenceCapabilityError = require('../persistence/contracts/persistence-capability-errors');
const { PERSISTENCE_CONTRACT_VERSION, CORE_GUARANTEES } = require('../persistence/contracts/persistence-capability.constants');
const { isTrustedPersistenceContract } = require('../persistence/contracts/persistence-capability-validator');
const { assertCredentialVault } = require('../security/credential-vault.interface');

const AgentLoop =
  require('../execution/agent-loop');

const PlanValidator = require('../planning/validation/plan-validator');
const IndependentPlanExecutionGate = require('../execution/independent-plan-execution-gate');

const AgentRegistry =
  require('../agent/boundary/agent-registry');
const { AgentDefinition } =
  require('../agent/boundary/agent-definition');

const ApprovalService =
  require('../agent/approval/approval-service');

const ExecutionPersistenceCoordinator = require('./execution-persistence-coordinator');
const { ExecutionProgressHub } = require('../execution/execution-progress');
const WorkflowExecutionCoordinator = require('./workflow-execution-coordinator');
const AgentExecutionCoordinator = require('./agent-execution-coordinator');
const ExecutionRecoveryCoordinator = require('./execution-recovery-coordinator');
const RequestExecutionCoordinator = require('./request-execution-coordinator');
const RuntimeInfrastructureCoordinator = require('./runtime-infrastructure-coordinator');
const { runApprovedApprovalResumes, isRecoveryBlocked } = require('./approved-approval-recovery');

function assertConcretePersistenceContract(persistence, capabilities, phase) {
  if (!persistence || typeof persistence.health !== 'function') return;
  const adapter = persistence.health()?.adapter || null;
  const valid = capabilities &&
    isTrustedPersistenceContract(capabilities) &&
    capabilities.adapter === adapter &&
    capabilities.contractVersion === PERSISTENCE_CONTRACT_VERSION &&
    Object.isFrozen(capabilities) &&
    Object.isFrozen(capabilities.capabilities) &&
    Array.isArray(capabilities.guarantees) &&
    CORE_GUARANTEES.every(guarantee => capabilities.guarantees.includes(guarantee));
  if (!valid) {
    throw new PersistenceCapabilityError({
      code: 'PERSISTENCE_CAPABILITY_CONTRACT_REQUIRED',
      message: 'A trusted, preflight-resolved persistence capability contract is required for concrete adapters',
      adapter,
      profile: capabilities?.profile || null,
      phase,
      expected: 'frozen-preflight-contract-with-core-guarantees',
      actual: 'missing-or-invalid'
    });
  }
}

const projectAuditProjection = require('./project-audit-summary');

class OrientRuntime {
  #credentialVault = null;
  #credentialVaultCleared = false;

  constructor({
    toolRegistry,
    agentOrchestrator,
    authorizationService = null,
    approvalService = null,
    actionAudit = null,
    persistence = null,
    workflowScheduler = null,
    tenantId = 'local',
    userId = 'local',
    workspaceId = 'local',
    maxConcurrent = 1,
    maxQueueDepth = 1000,
    workflowDispatchWindow = 2,
    workflowAgingQuantumMs = 30000,
    maxRetries = 2,
    leaseDurationMs = 30000,
    maxInputChars = 100000,
    maxToolInputChars = 50000,
    quotaPolicy = null,
    quotaService = null,
    agentRegistry = null,
    agentInvocationService = null,
    capabilityGovernance = null,
    approvalDecisionAuthorizer = null,
    ownerSessionAuthorizer = null,
    projectReviewStore = null,
    projectReviewFactory = null,
    deferPersistenceStartup = false,
    persistenceCapabilities = null,
    credentialVault = null
  }) {
    if (!toolRegistry) {
      throw new TypeError(
        'toolRegistry is required'
      );
    }

    if (!agentOrchestrator) {
      throw new TypeError(
        'agentOrchestrator is required'
      );
    }

    if (projectReviewStore !== null &&
        (typeof projectReviewStore.read !== 'function' || typeof projectReviewStore.commit !== 'function')) {
      throw Object.assign(new TypeError('Project review requires both read and commit'),
        { code: 'PROJECT_REVIEW_STORE_INCOMPLETE' });
    }
    assertConcretePersistenceContract(persistence, persistenceCapabilities, 'runtime-construction');
    if (credentialVault !== null) this.#credentialVault = assertCredentialVault(credentialVault);

    this.toolRegistry =
      toolRegistry;

    this.agentOrchestrator =
      agentOrchestrator;

    this.authorizationService =
      authorizationService;

    if (this.authorizationService && typeof this.toolRegistry.requireAuthorization === 'function') {
      this.toolRegistry.requireAuthorization();
    }

    const authorizeApprovalDecision = async ({ actorId, tenantId: decisionTenantId, approval }) => {
      const actorAuthorized = typeof approvalDecisionAuthorizer === 'function'
        ? await approvalDecisionAuthorizer({ actorId, tenantId: decisionTenantId, approval }) === true
        : false;
      return actorAuthorized &&
        decisionTenantId === (tenantId || 'local') &&
        !(approval?.tenantId && approval?.metadata?.tenantId &&
          approval.tenantId !== approval.metadata.tenantId) &&
        (approval?.tenantId === (tenantId || 'local') ||
          approval?.metadata?.tenantId === (tenantId || 'local'));
    };

    const durableApprovalEnabled =
      persistenceCapabilities?.capabilities?.['approval.durable']?.enabled === true;
    this.approvalService =
      approvalService ||
      (durableApprovalEnabled && persistence?.approvals
        ? new ApprovalService({
            repository: persistence.approvals,
            actionAudit,
            tenantId: tenantId || 'local',
            decisionAuthorizer: authorizeApprovalDecision
          })
        : null);

    // Injected services receive the same fail-closed policy unless the trusted
    // composition root explicitly supplied its own decision authorizer.
    if (this.approvalService && this.approvalService.decisionAuthorizer == null) {
      this.approvalService.decisionAuthorizer = authorizeApprovalDecision;
    }

    if (this.authorizationService && !this.authorizationService.approvalService) {
      this.authorizationService.approvalService = this.approvalService;
    }

    if (this.authorizationService && capabilityGovernance) {
      this.authorizationService.capabilityGovernance = capabilityGovernance;
    }

    this.persistence =
      persistence;
    const deferRuntimeInfrastructureStartup = deferPersistenceStartup === true ||
      (persistence && typeof persistence.health === 'function' &&
        persistenceCapabilities?.interfacesVerified !== true);
    this.ready = deferRuntimeInfrastructureStartup !== true;
    this.lifecycleState = this.ready ? 'READY' : 'CREATED';
    this.startPromise = null;
    this.startFailure = null;
    this.shutdownPromise = null;
    this.persistenceCapabilities = persistenceCapabilities;
    this.approvalRecoveryEnabled = !persistenceCapabilities || (
      persistenceCapabilities.capabilities?.['approval.durable']?.enabled === true &&
      persistenceCapabilities.capabilities?.['execution.resumeLease']?.enabled === true
    );

    this.tenantId = tenantId || 'local';
    this.userId = userId || 'local';
    this.workspaceId = workspaceId || 'local';
    this.maxInputChars = maxInputChars;

    this.progressHub = new ExecutionProgressHub();
    this.persistenceCoordinator = new ExecutionPersistenceCoordinator({
      projectReviewStore,
      persistence,
      tenantId: this.tenantId,
      persistedEventOffsets: new WeakMap(),
      progressHub: this.progressHub,
      persistenceCapabilities
    });

    this.agentRegistry =
      agentRegistry || new AgentRegistry();

    if (!this.agentRegistry.get('ORIENT_RUNTIME')) {
      this.agentRegistry.register(new AgentDefinition({
        id: 'ORIENT_RUNTIME',
        name: 'ORIENT Canonical Runtime',
        capabilities: ['*'],
        allowedMemoryScopes: ['*'],
        allowedAgentTargets: ['*'],
        risk: 'critical'
      }));
    }

    const workflowPersistenceEnabled = persistenceCapabilities
      ? persistenceCapabilities.capabilities?.['workflow.durable']?.enabled === true
      : true;

    this.infrastructureCoordinator = new RuntimeInfrastructureCoordinator({
      persistence,
      workflowScheduler,
      tenantId: this.tenantId,
      maxConcurrent,
      maxQueueDepth,
      workflowDispatchWindow,
      workflowAgingQuantumMs,
      maxRetries,
      leaseDurationMs,
      maxInputChars,
      maxToolInputChars,
      quotaPolicy,
      quotaService,
      deferStartup: deferRuntimeInfrastructureStartup,
      workflowPersistenceEnabled
    });

    this.workflowRepository = this.infrastructureCoordinator.workflowRepository;
    this.tenantQuotaRepository = this.infrastructureCoordinator.tenantQuotaRepository;
    this.workflowScheduler = this.infrastructureCoordinator.workflowScheduler;
    this.tenantQuotaPolicy = this.infrastructureCoordinator.tenantQuotaPolicy;
    this.quotaReady = this.infrastructureCoordinator.quotaReady;
    this.tenantQuotaService = this.infrastructureCoordinator.tenantQuotaService;
    this.recoveryReady = this.infrastructureCoordinator.recoveryReady;

    this.workflowExecutionCoordinator = new WorkflowExecutionCoordinator({
      scheduler: this.workflowScheduler,
      workflowRepository: this.workflowRepository,
      // Workflow persistence is capability-gated independently from core
      // execution persistence. Do not expose the adapter's event repository to
      // an ephemeral-only workflow coordinator.
      persistence: workflowPersistenceEnabled ? this.persistence : null,
      missionEventSink: this.infrastructureCoordinator.missionEventSink,
      tenantId: this.tenantId,
      userId: this.userId,
      workspaceId: this.workspaceId,
      executeRequest: (requestInput, options) => this.execute(requestInput, options)
    });

    this.agentLoop =
      new AgentLoop({
        toolRegistry,
        authorizationService,
        idempotencyRepository:
          persistence?.idempotency || null,
        maxToolInputChars,
        agentRegistry: this.agentRegistry,
        agentInvocationService,
        capabilityGovernance
      });

    // Use a separately instantiated deterministic verifier: planner-supplied
    // validation is evidence to compare, never the authority to start execution.
    this.planExecutionGate = new IndependentPlanExecutionGate({
      verifier: new PlanValidator({
        maxSteps: this.agentLoop.maxSteps,
        toolRegistry: this.toolRegistry
      })
    });

    this.projectReviewStore = projectReviewStore;
    this.projectReviewFactory = projectReviewFactory;
    this.agentExecutionCoordinator = new AgentExecutionCoordinator({
      agentOrchestrator: this.agentOrchestrator,
      agentLoop: this.agentLoop,
      checkpoint: (context, mode, reason, persistencePrincipal, approvalConsumption) =>
        this.checkpoint(context, mode, reason, persistencePrincipal, approvalConsumption),
      planExecutionGate: this.planExecutionGate,
      validateReplannedPlan: (nextPlan, previousFingerprint) => this.validateReplannedPlan(nextPlan, previousFingerprint)
    });

    this.executionRecoveryCoordinator = new ExecutionRecoveryCoordinator({
      agentOrchestrator: this.agentOrchestrator,
      persistExecution: (context, mode, persistencePrincipal) => this.persistExecution(context, mode, persistencePrincipal),
      persistEvents: (context, persistencePrincipal) => this.persistEvents(context, persistencePrincipal),
      checkpoint: (context, mode, reason, persistencePrincipal) => this.checkpoint(context, mode, reason, persistencePrincipal)
    });

    this.requestExecutionCoordinator = new RequestExecutionCoordinator({
      agentOrchestrator: this.agentOrchestrator,
      agentExecutionCoordinator: this.agentExecutionCoordinator,
      recoveryCoordinator: this.executionRecoveryCoordinator,
      persistence: this.persistence,
      persistenceCoordinator: this.persistenceCoordinator,
      quotaService: this.tenantQuotaService,
      quotaPolicy: this.tenantQuotaPolicy,
      approvalService: this.approvalService,
      tenantId: this.tenantId,
      userId: this.userId,
      workspaceId: this.workspaceId,
      maxInputChars: this.maxInputChars,
      ownerSessionAuthorizer
    });

    this.name =
      'ORIENT_RUNTIME';

    this.version =
      version;
  }

  start() {
    if (this.lifecycleState === 'READY') {
      return this.infrastructureCoordinator.start();
    }
    if (this.lifecycleState === 'STOPPING' || this.lifecycleState === 'STOPPED') {
      return Promise.reject(Object.assign(new Error('Runtime has stopped and cannot be restarted'), {
        code: 'RUNTIME_STOPPED',
        state: this.lifecycleState
      }));
    }
    if (this.lifecycleState === 'FAILED_TERMINAL') {
      return Promise.reject(this.startFailure || Object.assign(new Error('Runtime startup failed terminally'), {
        code: 'RUNTIME_STARTUP_FAILED_TERMINAL'
      }));
    }
    if (this.lifecycleState === 'STARTING') return this.startPromise;

    this.lifecycleState = 'STARTING';
    this.ready = false;

    let phase = 'validation';
    const operation = (async () => {
      try {
        assertConcretePersistenceContract(this.persistence, this.persistenceCapabilities, 'runtime-start');
        if (this.persistence && typeof this.persistence.health === 'function' &&
            this.persistenceCapabilities?.interfacesVerified !== true) {
          throw new PersistenceCapabilityError({
            code: 'PERSISTENCE_CAPABILITY_CONTRACT_UNVERIFIED',
            message: 'Persistence adapter interfaces must be verified before runtime startup',
            adapter: this.persistence.health()?.adapter || null,
            profile: this.persistenceCapabilities?.profile || null,
            phase: 'runtime-start',
            expected: 'interfacesVerified=true',
            actual: this.persistenceCapabilities?.interfacesVerified ?? false
          });
        }

        phase = 'infrastructure';
        const result = await this.infrastructureCoordinator.start();
        if (this.lifecycleState !== 'STOPPING') {
          phase = 'approval-recovery';
          await runApprovedApprovalResumes(this);
        }
        if (this.lifecycleState === 'STOPPING') {
          throw Object.assign(new Error('Runtime startup completed after shutdown began'), {
            code: 'RUNTIME_STOPPING',
            state: this.lifecycleState
          });
        }
        this.ready = true;
        this.lifecycleState = 'READY';
        return result;
      } catch (error) {
        this.ready = false;
        if (this.lifecycleState !== 'STOPPING') {
          const terminal = phase === 'infrastructure' && (
            this.infrastructureCoordinator.startFailure != null ||
            error?.code === 'PERSISTENCE_RECOVERY_PARTIAL_FAILURE' ||
            error?.retryable === false
          );
          this.lifecycleState = terminal ? 'FAILED_TERMINAL' : 'FAILED_RETRYABLE';
          if (terminal) this.startFailure = error;
        }
        throw error;
      }
    })();

    this.startPromise = operation;
    operation.catch(() => {
      if (this.startPromise === operation && this.lifecycleState === 'FAILED_RETRYABLE') {
        this.startPromise = null;
      }
    });
    return operation;
  }

  persistEvents(context, persistencePrincipal = null) {
    return this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
  }

  async persistExecution(context, mode = 'update', persistencePrincipal = null) {
    return this.persistenceCoordinator.persistExecution(context, mode, persistencePrincipal);
  }

  async checkpoint(context, mode = 'update', reason = 'runtime_checkpoint', persistencePrincipal = null, approvalConsumption = null) {
    return this.persistenceCoordinator.checkpoint(context, mode, reason, persistencePrincipal, approvalConsumption);
  }

  planFingerprint(plan) {
    return this.requestExecutionCoordinator.planFingerprint(plan);
  }

  validateReplannedPlan(plan, previousFingerprint) {
    return this.requestExecutionCoordinator.validateReplannedPlan(plan, previousFingerprint);
  }

  shutdown(options = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.lifecycleState === 'STOPPED') return Promise.resolve();

    this.ready = false;
    this.lifecycleState = 'STOPPING';
    const startup = this.startPromise;

    const operation = (async () => {
      if (startup) {
        try {
          await startup;
        } catch {
          // Startup diagnostics remain available through startFailure. Shutdown
          // must still attempt to close infrastructure after a failed start.
        }
      }

      let result;
      let infrastructureError = null;
      let cleanupError = null;

      try {
        result = await this.infrastructureCoordinator.shutdown(options);
      } catch (error) {
        infrastructureError = error;
      } finally {
        if (this.#credentialVault && !this.#credentialVaultCleared) {
          this.#credentialVaultCleared = true;
          try {
            await this.#credentialVault.clear();
          } catch (error) {
            cleanupError = error;
          }
        }
      }

      if (infrastructureError) {
        this.lifecycleState = 'FAILED_TERMINAL';
        this.startFailure = this.startFailure || infrastructureError;
        if (cleanupError && (typeof infrastructureError === 'object' || typeof infrastructureError === 'function')) {
          try {
            Object.defineProperty(infrastructureError, 'cleanupError', {
              value: cleanupError,
              enumerable: false,
              configurable: false,
              writable: false
            });
          } catch {}
        }
        throw infrastructureError;
      }

      if (cleanupError) {
        this.lifecycleState = 'FAILED_TERMINAL';
        const error = new Error('Credential vault cleanup failed');
        error.code = 'CREDENTIAL_VAULT_CLEAR_FAILED';
        this.startFailure = this.startFailure || error;
        throw error;
      }

      this.lifecycleState = 'STOPPED';
      return result;
    })();

    this.shutdownPromise = operation;
    return operation;
  }

  assertReady(operation) {
    if (this.lifecycleState === 'READY' && this.ready === true) return true;
    const stopped = this.lifecycleState === 'STOPPED';
    throw Object.assign(new Error(`Runtime is not ready for ${operation || 'this operation'}`), {
      code: stopped ? 'RUNTIME_STOPPED' : 'RUNTIME_NOT_READY',
      state: this.lifecycleState,
      operation: operation || null
    });
  }

  requirePersistenceCapability(name) {
    if (!this.persistenceCapabilities) return true;
    const capability = this.persistenceCapabilities.capabilities?.[name];
    if (!capability?.enabled) {
      throw Object.assign(new Error(`Persistence capability "${name}" is not enabled`), {
        code: 'PERSISTENCE_CAPABILITY_MISSING',
        adapter: this.persistenceCapabilities.adapter,
        profile: this.persistenceCapabilities.profile,
        capability: name,
        phase: 'runtime'
      });
    }
    return capability;
  }

  async executeWorkflow(input, options = {}) {
    this.assertReady('executeWorkflow');
    if (this.persistenceCapabilities) {
      const durableEnabled = this.persistenceCapabilities.capabilities?.['workflow.durable']?.enabled === true;
      const ephemeralEnabled = this.persistenceCapabilities.capabilities?.['workflow.ephemeral']?.enabled === true;
      if (!durableEnabled && !ephemeralEnabled) {
        this.requirePersistenceCapability('workflow.durable');
      }
    }
    return this.workflowExecutionCoordinator.execute(input, options);
  }

  async assertOwnerSessionContext(ownerSessionContext) {
    return this.requestExecutionCoordinator.assertOwnerSessionContext(ownerSessionContext);
  }

  async execute(input, options = {}) {
    this.assertReady('execute');
    return this.requestExecutionCoordinator.execute(input, options);
  }

  async isCurrentApprovalChallenge(executionId, approvalId, persistencePrincipal = null) {
    if (!executionId || !approvalId ||
        typeof this.workflowExecutionCoordinator?.findApprovalBlockedWorkflow !== 'function') return true;
    const workflow = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow(executionId, persistencePrincipal);
    if (!workflow) return true;
    return workflow.metadata?.approvalId === approvalId;
  }

  async resume(executionId, options = {}, ownerSessionContext = null, persistencePrincipal = null) {
    this.assertReady('resume');
    if (persistencePrincipal) {
      const execution = await this.persistence?.executions?.findById?.(executionId, {
        tenantId: this.tenantId, persistencePrincipal
      });
      require('../execution/project-confirmation').assertNoProjectReview(execution);
      const workflow = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow(executionId, persistencePrincipal);
      if (isRecoveryBlocked(execution) || isRecoveryBlocked(workflow)) {
        throw Object.assign(new Error('Execution is durably blocked from approval recovery'), {
          code: 'APPROVAL_RECOVERY_BLOCKED'
        });
      }
    }
    this.requirePersistenceCapability('execution.resumeLease');
    try {
      const result = await this.requestExecutionCoordinator.resume(executionId, {
        ...options,
        ownerSessionContext,
        persistencePrincipal
      });
      await this.workflowExecutionCoordinator.reconcileApprovalResume(executionId, result, persistencePrincipal);
      return result;
    } catch (error) {
      if (error?.code === 'APPROVAL_EXPIRED' && error.approvalId) {
        if (!(await this.isCurrentApprovalChallenge(executionId, error.approvalId, persistencePrincipal))) {
          throw error;
        }
        try {
          if (typeof this.persistence?.executions?.requestCancellation !== 'function') {
            throw Object.assign(new Error('Durable execution cancellation storage is required'), {
              code: 'EXECUTION_CANCELLATION_STORAGE_REQUIRED'
            });
          }
          const requested = await this.persistence.executions.requestCancellation(
            executionId,
            'approval_expired',
            { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
          );
          if (!requested) {
            throw Object.assign(new Error('Expired approval execution was not found'), {
              code: 'EXECUTION_NOT_FOUND'
            });
          }
          await this.workflowExecutionCoordinator.expireApprovalWorkflow(executionId, error.approvalId, persistencePrincipal);
        } catch (reconciliationError) {
          throw Object.assign(new Error('Expired approval could not be reconciled safely'), {
            code: 'APPROVAL_EXPIRY_RECONCILIATION_FAILED',
            cause: reconciliationError,
            approvalError: error
          });
        }
      } else if (error?.code === 'APPROVAL_REQUIRED' && error.executionContext?.approvalId) {
        await this.workflowExecutionCoordinator.updateApprovalChallenge(
          executionId,
          error.executionContext.approvalId,
          persistencePrincipal
        );
      } else if (typeof this.persistence?.executions?.findById === 'function') {
        const durable = await this.persistence.executions.findById(executionId, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
        if (durable && ['completed', 'failed', 'cancelled'].includes(String(durable.status || '').toLowerCase())) {
          await this.workflowExecutionCoordinator.reconcileApprovalResume(executionId, { execution: durable }, persistencePrincipal);
        }
      }
      throw error;
    }
  }


  async cancelExecution(executionId, { reason = 'Execution cancellation requested', persistencePrincipal = null } = {}) {
    this.assertReady('cancelExecution');
    if (persistencePrincipal && executionId) {
      const current = await this.persistence?.executions?.findById?.(executionId, {
        tenantId: this.tenantId, persistencePrincipal
      });
      require('../execution/project-confirmation').assertNoProjectReview(current);
    }
    this.requirePersistenceCapability('execution.cancellation');
    if (!this.persistence?.executions?.requestCancellation) {
      throw Object.assign(new Error('Durable execution cancellation storage is required'), {
        code: 'EXECUTION_CANCELLATION_STORAGE_REQUIRED'
      });
    }
    if (!executionId) {
      throw Object.assign(new Error('executionId is required'), { code: 'EXECUTION_ID_REQUIRED' });
    }

    const requested = await this.persistence.executions.requestCancellation(
      executionId,
      reason,
      { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
    );

    if (!requested) {
      throw Object.assign(new Error(`Execution not found: ${executionId}`), {
        code: 'EXECUTION_NOT_FOUND'
      });
    }

    await this.workflowExecutionCoordinator.cancelApprovalWorkflow(executionId, reason, persistencePrincipal);

    return {
      executionId: requested.executionId,
      tenantId: requested.metadata?.tenantId || this.tenantId,
      status: requested.status,
      cancellationRequested: Boolean(requested.cancellationRequested),
      cancellationReason: requested.cancellationReason || null,
      terminal: ['completed', 'failed', 'cancelled'].includes(requested.status)
    };
  }

  async getExecutionApprovals(executionId, { persistencePrincipal = null } = {}) {
    this.requirePersistenceCapability('approval.durable');
    if (!this.approvalService?.listForExecution) {
      throw Object.assign(new Error('Approval service is required for approval status'), {
        code: 'APPROVAL_SERVICE_REQUIRED'
      });
    }

    if (!executionId) {
      throw Object.assign(new Error('executionId is required'), {
        code: 'EXECUTION_ID_REQUIRED'
      });
    }

    if (this.persistence?.executions?.findById) {
      const execution = await this.persistence.executions.findById(executionId, {
        tenantId: this.tenantId,
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      });
      if (!execution) {
        throw Object.assign(new Error(`Execution not found: ${executionId}`), {
          code: 'EXECUTION_NOT_FOUND'
        });
      }
    }

    return this.approvalService.listForExecution({
      executionId,
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
  }

  preparePersonalDraft(principal, body) {
    this.assertReady('preparePersonalDraft');
    const verified = require('../security/persistence-principal').assertPrincipalTenant(principal, this.tenantId);
    if (verified.role !== 'user') throw new AppError('User required', 403, 'USER_AUTH_REQUIRED');
    return require('./personal-draft').prepare(body);
  }

  async listExecutionSummaries({ limit = 50, offset = 0, persistencePrincipal = null, personalStatus = false } = {}) {
    if (!this.persistence?.executions?.findAll) {
      throw Object.assign(new Error('Durable execution storage is required for history'), {
        code: 'EXECUTION_STORAGE_REQUIRED'
      });
    }
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 10000)) : 0;
    const scope = {
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {}),
      ...(personalStatus ? { personalTasksOnly: true } : {})
    };
    let total;
    let page;
    if (typeof this.persistence.executions.findPage === 'function') {
      const result = await this.persistence.executions.findPage({
        ...scope,
        limit: boundedLimit,
        offset: boundedOffset
      });
      total = result.total;
      page = result.executions;
    } else {
      const executions = await this.persistence.executions.findAll(scope);
      const ordered = executions.sort((a, b) =>
        Date.parse(b.updatedAt || b.startedAt || 0) - Date.parse(a.updatedAt || a.startedAt || 0)
      );
      total = ordered.length;
      page = ordered.slice(boundedOffset, boundedOffset + boundedLimit);
    }
    if (personalStatus) {
      const executions = await require('./user-task-status').project(this, page, persistencePrincipal);
      return { total, limit: boundedLimit, offset: boundedOffset, executions };
    }
    return {
      total,
      limit: boundedLimit,
      offset: boundedOffset,
      executions: page.map(execution => ({
        ...confirmedReview(this, execution, persistencePrincipal),
        ...projectOutcomeFields(execution.metadata?.projectOutcome, execution.status, persistencePrincipal),
        executionId: execution.executionId,
        requestId: execution.requestId,
        goalId: execution.goalId,
        status: execution.status,
        agentLifecycle: execution.agentLifecycle,
        currentStep: execution.currentStep,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        updatedAt: execution.updatedAt,
        cancellationRequested: Boolean(execution.cancellationRequested)
      }))
    };
  }

  async getDecisionForExecution({ approvalId, executionId, persistencePrincipal }) {
    this.assertReady('getDecisionForExecution');
    this.requirePersistenceCapability('approval.durable');
    if (!this.approvalService?.getDecisionForExecution) {
      throw new AppError('Durable approval service is required', 503, 'APPROVAL_SERVICE_REQUIRED');
    }
    return this.approvalService.getDecisionForExecution({
      approvalId, executionId, tenantId: this.tenantId, persistencePrincipal
    });
  }

  async decideApproval(options = {}) {
    this.assertReady('decideApproval');
    this.requirePersistenceCapability('approval.durable');
    if (!this.approvalService?.decide) {
      throw Object.assign(new Error('Durable approval service is required'), { code: 'APPROVAL_SERVICE_REQUIRED' });
    }
    try {
      return await this.approvalService.decide({ ...options, tenantId: options.tenantId || this.tenantId, ...(options.persistencePrincipal ? { persistencePrincipal: options.persistencePrincipal } : {}) });
    } catch (error) {
      if (error?.code === 'APPROVAL_EXPIRED' && options.executionId && options.approvalId) {
        if (!(await this.isCurrentApprovalChallenge(options.executionId, options.approvalId, options.persistencePrincipal || null))) {
          throw error;
        }
        try {
          if (typeof this.persistence?.executions?.requestCancellation === 'function') {
            await this.persistence.executions.requestCancellation(
              options.executionId,
              'approval_expired',
              { tenantId: options.tenantId || this.tenantId, ...(options.persistencePrincipal ? { persistencePrincipal: options.persistencePrincipal } : {}) }
            );
          }
          await this.workflowExecutionCoordinator.expireApprovalWorkflow(
            options.executionId,
            options.approvalId,
            options.persistencePrincipal || null
          );
        } catch (reconciliationError) {
          throw Object.assign(new Error('Expired approval could not be reconciled safely'), {
            code: 'APPROVAL_EXPIRY_RECONCILIATION_FAILED',
            cause: reconciliationError,
            approvalError: error
          });
        }
      }
      throw error;
    }
  }

  async listPendingApprovals({ limit = 100, persistencePrincipal = null } = {}) {
    this.requirePersistenceCapability('approval.durable');
    if (!this.approvalService?.listPending) {
      throw Object.assign(new Error('Approval service is required for the pending inbox'), {
        code: 'APPROVAL_SERVICE_REQUIRED'
      });
    }
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 100;
    return this.approvalService.listPending({ tenantId: this.tenantId, limit: boundedLimit, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
  }

  async getExecutionEvents(executionId, { limit = 200, persistencePrincipal = null } = {}) {
    if (!this.persistence?.events?.findByExecutionId) {
      throw Object.assign(new Error('Durable execution event storage is required'), {
        code: 'EXECUTION_EVENT_STORAGE_REQUIRED'
      });
    }
    if (!executionId) {
      throw Object.assign(new Error('executionId is required'), {
        code: 'EXECUTION_ID_REQUIRED'
      });
    }
    const execution = await this.persistence?.executions?.findById?.(executionId, {
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
    if (!execution) {
      throw Object.assign(new Error(`Execution not found: ${executionId}`), {
        code: 'EXECUTION_NOT_FOUND'
      });
    }
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 200;
    const events = await this.persistence.events.findByExecutionId(executionId, {
      tenantId: this.tenantId,
      limit: boundedLimit,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });
    return events.slice(-boundedLimit);
  }

  async getExecutionStatus(executionId, { persistencePrincipal = null, includeProjectAuditSummary = false } = {}) {
    if (!this.persistence?.executions?.findById) {
      throw Object.assign(new Error('Durable execution storage is required for status'), {
        code: 'EXECUTION_STORAGE_REQUIRED'
      });
    }

    if (!executionId) {
      throw Object.assign(new Error('executionId is required'), {
        code: 'EXECUTION_ID_REQUIRED'
      });
    }

    const execution = await this.persistence.executions.findById(executionId, {
      tenantId: this.tenantId,
      ...(persistencePrincipal ? { persistencePrincipal } : {})
    });

    if (!execution) {
      throw Object.assign(new Error(`Execution not found: ${executionId}`), {
        code: 'EXECUTION_NOT_FOUND'
      });
    }

    const auditProjection = includeProjectAuditSummary && persistencePrincipal
      ? projectAuditProjection(execution) : null;
    return {
      ...(auditProjection || {}),
      ...confirmedReview(this, execution, persistencePrincipal),
      ...projectOutcomeFields(execution.metadata?.projectOutcome, execution.status, persistencePrincipal),
      executionId: execution.executionId,
      requestId: execution.requestId,
      goalId: execution.goalId,
      tenantId: execution.metadata?.tenantId || this.tenantId,
      status: execution.status,
      cancellationRequested: Boolean(execution.cancellationRequested),
      cancellationReason: execution.cancellationReason || null,
      agentLifecycle: execution.agentLifecycle,
      currentStep: execution.currentStep,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      updatedAt: execution.updatedAt,
      result: execution.result
    };
  }

}

module.exports =
  OrientRuntime;
