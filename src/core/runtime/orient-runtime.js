const version = require('../version');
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

class OrientRuntime {
  #credentialVault = null;
  #credentialVaultCleared = false;

  constructor({
    toolRegistry,
    agentOrchestrator,
    authorizationService = null,
    approvalService = null,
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
    this.approvalRecoveryPromise = null;
    this.approvalRecoveryCompleted = false;
    this.shutdownPromise = null;
    this.persistenceCapabilities = persistenceCapabilities;

    this.tenantId = tenantId || 'local';
    this.userId = userId || 'local';
    this.workspaceId = workspaceId || 'local';
    this.maxInputChars = maxInputChars;

    this.progressHub = new ExecutionProgressHub();
    this.persistenceCoordinator = new ExecutionPersistenceCoordinator({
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

    this.agentExecutionCoordinator = new AgentExecutionCoordinator({
      agentOrchestrator: this.agentOrchestrator,
      agentLoop: this.agentLoop,
      checkpoint: (context, mode, reason, persistencePrincipal) => this.checkpoint(context, mode, reason, persistencePrincipal),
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
      return Promise.resolve(this.infrastructureCoordinator.start()).then(async result => {
        if (!this.approvalRecoveryCompleted) {
          try {
            await this.#recoverApprovedApprovalResumes();
          } catch (recoveryError) {
            this.approvalRecoveryFailure = recoveryError?.code || 'APPROVAL_RESUME_RECOVERY_FAILED';
          } finally {
            this.approvalRecoveryCompleted = true;
          }
        }
        return result;
      });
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
        try {
          await this.#recoverApprovedApprovalResumes();
        } catch (recoveryError) {
          this.approvalRecoveryFailure = recoveryError?.code || 'APPROVAL_RESUME_RECOVERY_FAILED';
        } finally {
          this.approvalRecoveryCompleted = true;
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

  async #recoverApprovedApprovalResumes() {
    if (this.approvalRecoveryCompleted) return 0;
    if (this.approvalRecoveryPromise) return this.approvalRecoveryPromise;
    const operation = this.#runApprovedApprovalResumes();
    this.approvalRecoveryPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.approvalRecoveryPromise === operation) this.approvalRecoveryPromise = null;
    }
  }

  async #runApprovedApprovalResumes() {
    const canReadWorkflows = typeof this.workflowRepository?.findAll === 'function';
    const canReadExecutions = typeof this.persistence?.executions?.findAll === 'function' &&
      typeof this.persistence?.checkpoints?.findLatest === 'function';
    if (!canReadWorkflows && !canReadExecutions) return 0;
    if (!this.approvalService && this.persistenceCapabilities?.capabilities?.['approval.durable']?.enabled !== true) return 0;

    const candidates = new Map();
    if (canReadWorkflows) {
      const workflows = await this.workflowRepository.findAll({
        tenantId: this.tenantId, userId: this.userId, includeUnowned: true
      });
      if (!Array.isArray(workflows)) {
        throw Object.assign(new Error('Workflow recovery requires an enumerable durable workflow repository'), {
          code: 'APPROVAL_RESUME_WORKFLOW_ENUMERATION_UNAVAILABLE'
        });
      }
      for (const workflow of workflows) {
        const metadata = workflow?.metadata;
        if (metadata?.approvalBlocked !== true ||
            metadata?.recovery?.status === 'recovery_blocked') continue;
        const executionId = String(metadata.approvalExecutionId || '');
        const approvalId = String(metadata.approvalId || '');
        if (!executionId || !approvalId) continue;
        const workflowUserIds = [workflow.userId, metadata.userId]
          .filter(value => value !== null && value !== undefined && value !== '');
        const workflowIdentityError = !this.userId || workflowUserIds.length === 0
          ? 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING'
          : workflowUserIds.some(userId => String(userId) !== String(this.userId))
            ? 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISMATCH'
            : null;
        if (workflowIdentityError) {
          candidates.set(executionId, {
            executionId,
            approvalId,
            workflow: null,
            workflowIdentityFailure: { workflowId: workflow.workflowId || null, code: workflowIdentityError },
            recoveryError: Object.assign(new Error('Approval workflow ownership could not be verified for this runtime user'), {
              code: workflowIdentityError,
              executionId
            })
          });
          this.approvalRecoveryFailure = workflowIdentityError;
          continue;
        }
        candidates.set(executionId, { executionId, approvalId, workflow });
      }
    }

    if (canReadExecutions) {
      const executions = await this.persistence.executions.findAll({
        tenantId: this.tenantId, userId: this.userId, includeUnowned: true
      });
      if (!Array.isArray(executions)) {
        throw Object.assign(new Error('Execution recovery requires an enumerable durable execution repository'), {
          code: 'APPROVAL_RESUME_EXECUTION_ENUMERATION_UNAVAILABLE'
        });
      }
      for (const execution of executions) {
        const executionId = String(execution?.executionId || execution?.id || '');
        if (!executionId) continue;
        const executionUserIds = [execution.userId, execution.metadata?.userId]
          .filter(value => value !== null && value !== undefined && value !== '');
        if (!this.userId || executionUserIds.length === 0 ||
            executionUserIds.some(userId => String(userId) !== String(this.userId))) {
          const existingCandidate = candidates.get(executionId);
          const code = executionUserIds.length === 0
            ? 'APPROVAL_RESUME_EXECUTION_USER_ID_MISSING'
            : 'APPROVAL_RESUME_EXECUTION_USER_ID_MISMATCH';
          if (existingCandidate) {
            existingCandidate.recoveryError = Object.assign(new Error('Approval execution ownership could not be verified for this runtime user'), {
              code, executionId
            });
            existingCandidate.execution = null;
          }
          this.approvalRecoveryFailure = code;
          continue;
        }
        let existingCandidate = candidates.get(executionId);
        const linkedWorkflowId = String(execution.workflowId || execution.metadata?.workflowId || '');
        if (!existingCandidate && linkedWorkflowId) {
          const code = 'APPROVAL_RESUME_WORKFLOW_NOT_IN_USER_SCOPE';
          existingCandidate = {
            executionId, approvalId: null, workflow: null,
            workflowIdentityFailure: { workflowId: linkedWorkflowId, code },
            recoveryError: Object.assign(new Error('Linked approval workflow is not visible in the current runtime user scope'), {
              code, executionId, workflowId: linkedWorkflowId
            })
          };
          candidates.set(executionId, existingCandidate);
          this.approvalRecoveryFailure = code;
        }
        const executionRecoveryBlocked = execution.metadata?.recovery?.status === 'recovery_blocked' ||
          String(execution.cancellationReason || '').startsWith('approval_recovery_blocked:');
        if (execution.cancellationRequested === true || executionRecoveryBlocked) {
          if (existingCandidate) {
            existingCandidate.execution = execution;
            existingCandidate.recoveryError = Object.assign(new Error('Execution is durably blocked from approval recovery'), {
              code: 'APPROVAL_RECOVERY_BLOCKED',
              executionId
            });
          }
          continue;
        }

        let checkpoint;
        try {
          checkpoint = await this.persistence.checkpoints.findLatest(executionId, {
            tenantId: this.tenantId
          });
        } catch (checkpointError) {
          const existing = candidates.get(executionId);
          if (existing) {
            existing.execution = execution;
            if (!existing.recoveryError) existing.recoveryError = checkpointError;
          } else if (execution.metadata?.pendingStepInputs && Object.keys(execution.metadata.pendingStepInputs).length) {
            candidates.set(executionId, { executionId, approvalId: null, workflow: null, execution, recoveryError: checkpointError });
          }
          continue;
        }
        const snapshot = checkpoint?.snapshot;
        const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
        let challenge = null;
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (events[index]?.type === 'approval.challenge.persisted' &&
              typeof events[index]?.data?.approvalId === 'string') {
            challenge = events[index];
            break;
          }
        }
        let existing = candidates.get(executionId);
        if (challenge && typeof this.workflowRepository?.findByApprovalExecutionId === 'function') {
          const linkedWorkflow = await this.workflowRepository.findByApprovalExecutionId({
            executionId, tenantId: this.tenantId, userId: this.userId
          });
          if (linkedWorkflow?.identityFailureCode) {
            const code = linkedWorkflow.identityFailureCode === 'WORKFLOW_USER_ID_MISSING'
              ? 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING'
              : 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISMATCH';
            existing = {
              ...(existing || {}),
              executionId,
              approvalId: challenge.data.approvalId,
              workflow: null,
              workflowIdentityFailure: { code },
              recoveryError: Object.assign(new Error('Linked approval workflow ownership could not be verified'), {
                code, executionId
              })
            };
            candidates.set(executionId, existing);
            this.approvalRecoveryFailure = code;
          } else if (linkedWorkflow) {
            if (existing?.workflowIdentityFailure?.code === 'APPROVAL_RESUME_WORKFLOW_NOT_IN_USER_SCOPE') {
              existing.recoveryError = null;
              existing.workflowIdentityFailure = null;
            }
            existing = { ...(existing || {}), executionId, workflow: linkedWorkflow };
            candidates.set(executionId, existing);
          }
        }
        const checkpointWorkflowId = String(
          execution.workflowId || execution.metadata?.workflowId ||
          snapshot?.workflowId || snapshot?.metadata?.workflowId || ''
        );
        if (!existing && checkpointWorkflowId) {
          const code = 'APPROVAL_RESUME_WORKFLOW_NOT_IN_USER_SCOPE';
          existing = {
            executionId, approvalId: null, workflow: null,
            workflowIdentityFailure: { workflowId: checkpointWorkflowId, code },
            recoveryError: Object.assign(new Error('Linked approval workflow is not visible in the current runtime user scope'), {
              code, executionId, workflowId: checkpointWorkflowId
            })
          };
          candidates.set(executionId, existing);
          this.approvalRecoveryFailure = code;
        }
        const userIds = [
          snapshot?.userId,
          snapshot?.metadata?.userId,
          execution.userId,
          execution.metadata?.userId,
          existing?.workflow?.userId,
          existing?.workflow?.metadata?.userId
        ].filter(value => value !== null && value !== undefined && value !== '');
        if (userIds.length === 0 || !this.userId ||
            userIds.some(userId => String(userId) !== String(this.userId))) {
          const code = userIds.length === 0
            ? 'APPROVAL_RESUME_CHECKPOINT_USER_ID_MISSING'
            : 'APPROVAL_RESUME_CHECKPOINT_USER_ID_MISMATCH';
          if (existing) {
            if (!existing.recoveryError) {
              existing.recoveryError = Object.assign(new Error('Approval checkpoint ownership could not be verified for this runtime user'), {
                code, executionId
              });
            }
            existing.execution = execution;
          } else {
            this.approvalRecoveryFailure = code;
          }
          continue;
        }
        if (!challenge) {
          if (existing) existing.execution = execution;
          continue;
        }

        const approvalId = challenge.data.approvalId;
        if (existing) existing.execution = execution;
        if (existing?.approvalId && existing.approvalId !== approvalId) {
          existing.recoveryError = Object.assign(new Error('Workflow and execution checkpoints disagree about the active approval challenge'), {
            code: 'APPROVAL_RESUME_CHALLENGE_MISMATCH',
            executionId
          });
          continue;
        }
        candidates.set(executionId, {
          ...(existing || {}),
          executionId,
          approvalId,
          workflow: existing?.workflow || null,
          execution
        });
      }
    }

    for (const candidate of candidates.values()) {
      if (candidate.workflow && !candidate.execution && !candidate.recoveryError) {
        candidate.recoveryError = Object.assign(new Error('Approval recovery requires a matching durable execution record'), {
          code: 'APPROVAL_RESUME_EXECUTION_NOT_FOUND',
          executionId: candidate.executionId
        });
      }
    }

    if (candidates.size === 0) return 0;
    if (typeof this.approvalService?.getDecisionForExecution !== 'function' ||
        typeof this.approvalService?.getApprovedForExecution !== 'function' ||
        typeof this.requestExecutionCoordinator?.resume !== 'function') {
      throw Object.assign(new Error('Approved execution recovery dependencies are unavailable'), {
        code: 'APPROVAL_RESUME_RECOVERY_UNAVAILABLE'
      });
    }

    let recovered = 0;
    for (const candidate of candidates.values()) {
      const { executionId, approvalId } = candidate;
      try {
        if (candidate.recoveryError) throw candidate.recoveryError;
        if (!approvalId) throw Object.assign(new Error('Approval challenge is unavailable for recovery'), { code: 'APPROVAL_RESUME_CHALLENGE_UNAVAILABLE' });
        const approvalRecord = await this.approvalService.getDecisionForExecution({
        approvalId,
        executionId,
        tenantId: this.tenantId
      });
      if (approvalRecord?.decision?.status !== 'approved') continue;

      const persistedExecutionStatus = String(candidate.execution?.status || '').toLowerCase();
      if (['completed', 'failed', 'cancelled'].includes(persistedExecutionStatus)) {
        const terminalResult = {
          execution: candidate.execution,
          result: candidate.execution.result ?? candidate.execution.output ?? null
        };
        const reconciled = await this.workflowExecutionCoordinator.reconcileApprovalResume(
          executionId,
          terminalResult
        );
        if (!reconciled) {
          const stillBlocked = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow(executionId);
          if (stillBlocked) {
            throw Object.assign(new Error('Terminal approved execution could not be reconciled with its workflow'), {
              code: 'APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE',
              executionId,
              approvalId
            });
          }
        }
        recovered += 1;
        continue;
      }

      if (!approvalRecord.used) {
        try {
          const approved = await this.approvalService.getApprovedForExecution({
            approvalId,
            executionId,
            tenantId: this.tenantId
          });
          if (!approved) continue;
        } catch (error) {
          if (error?.code !== 'APPROVAL_EXPIRED') throw error;
          const currentWorkflow = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow(executionId);
          if (candidate.workflow && !currentWorkflow) continue;
          if (currentWorkflow && currentWorkflow.metadata?.approvalId !== approvalId) continue;
          if (typeof this.persistence?.executions?.requestCancellation !== 'function') {
            throw Object.assign(new Error('Durable execution cancellation storage is required to recover an expired approval'), {
              code: 'EXECUTION_CANCELLATION_STORAGE_REQUIRED'
            });
          }
          await this.persistence.executions.requestCancellation(executionId, 'approval_expired', {
            tenantId: this.tenantId,
            userId: this.userId
          });
          if (currentWorkflow) {
            const expiredWorkflow = await this.workflowExecutionCoordinator.expireApprovalWorkflow(executionId, approvalId);
            if (!expiredWorkflow) throw Object.assign(new Error('Expired approval workflow could not be reconciled'), {
              code: 'APPROVAL_EXPIRY_RECOVERY_INCOMPLETE'
            });
          } else {
            const cancelled = await this.requestExecutionCoordinator.resume(executionId, {
              ownerSessionContext: null,
              persistencePrincipal: null
            });
            if (String(cancelled?.execution?.status || '').toLowerCase() !== 'cancelled') {
              throw Object.assign(new Error('Expired approval cancellation did not reach a terminal state'), {
                code: 'APPROVAL_EXPIRY_RECOVERY_INCOMPLETE',
                executionId,
                approvalId
              });
            }
          }
          recovered += 1;
          continue;
        }
      }

      const resumeOptions = {
        ownerSessionContext: null,
        persistencePrincipal: null
      };
      if (!approvalRecord.used) resumeOptions.approval = { approvalId };

      const result = await this.requestExecutionCoordinator.resume(executionId, resumeOptions);
      const status = String(result?.execution?.status || '').toLowerCase();
      if (!['completed', 'failed', 'cancelled'].includes(status)) {
        throw Object.assign(new Error('Approved execution recovery did not reach a terminal state'), {
          code: 'APPROVAL_RESUME_RECOVERY_INCOMPLETE',
          executionId,
          approvalId
        });
      }
      const reconciled = await this.workflowExecutionCoordinator.reconcileApprovalResume(executionId, result);
      if (!reconciled) {
        const stillBlocked = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow(executionId);
        if (stillBlocked) {
          throw Object.assign(new Error('Approved workflow recovery could not be reconciled'), {
            code: 'APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE',
            executionId,
            approvalId
          });
        }
      }
      recovered += 1;
      } catch (recoveryError) {
        try {
          const outcome = await this.#markApprovalRecoveryBlocked(candidate, recoveryError);
          if (!outcome.persisted || outcome.writeFailureCode) {
            this.approvalRecoveryFailure = outcome.writeFailureCode ||
              candidate.workflowIdentityFailure?.code || candidate.recoveryError?.code ||
              'APPROVAL_RECOVERY_BLOCK_PERSIST_FAILED';
          }
        } catch (markError) {
          this.approvalRecoveryFailure = markError?.code ||
            candidate.workflowIdentityFailure?.code || candidate.recoveryError?.code ||
            'APPROVAL_RECOVERY_BLOCK_PERSIST_FAILED';
        }
      }
    }
    return recovered;
  }

  async #markApprovalRecoveryBlocked(candidate, error) {
    const code = /^[A-Z0-9_]{1,100}$/.test(String(error?.code || ''))
      ? String(error.code)
      : 'APPROVAL_RESUME_RECOVERY_FAILED';
    const recovery = {
      status: 'recovery_blocked',
      reason: { code },
      blockedAt: new Date().toISOString()
    };
    const ownedUserIds = [
      candidate.execution?.userId,
      candidate.execution?.metadata?.userId,
      candidate.workflow?.userId,
      candidate.workflow?.metadata?.userId
    ].filter(value => value !== null && value !== undefined && value !== '');
    if (!this.userId || ownedUserIds.length === 0 ||
        ownedUserIds.some(userId => String(userId) !== String(this.userId))) {
      throw Object.assign(new Error('Approval recovery write rejected for a record outside the runtime user scope'), {
        code: 'APPROVAL_RESUME_USER_ID_MISMATCH',
        executionId: candidate.executionId
      });
    }
    let persisted = false;
    let executionWriteError = null;
    const executionId = String(candidate.executionId || '');
    if (executionId && typeof this.persistence?.executions?.update === 'function') {
      try {
        const current = candidate.execution || await this.persistence.executions.findById?.(executionId, { tenantId: this.tenantId, userId: this.userId });
        if (current && !['completed', 'failed', 'cancelled'].includes(String(current.status || '').toLowerCase())) {
          const updated = await this.persistence.executions.update(executionId, {
            metadata: { ...(current.metadata || {}), recovery }
          }, { tenantId: this.tenantId, userId: this.userId });
          persisted = Boolean(updated);
        }
      } catch (error) {
        executionWriteError = error;
      }
    }
    let workflowWriteError = null;
    if (candidate.workflow && typeof this.workflowRepository?.save === 'function') {
      try {
        await this.workflowRepository.save({
          ...candidate.workflow,
          metadata: { ...(candidate.workflow.metadata || {}), recovery }
        }, this.tenantId, { userId: this.userId });
        persisted = true;
      } catch (error) {
        workflowWriteError = error;
      }
    }
    const cancellationCode = code;
    if (executionWriteError && executionId && typeof this.persistence?.executions?.requestCancellation === 'function') {
      const cancellation = await this.persistence.executions.requestCancellation(
        executionId,
        'approval_recovery_blocked:' + cancellationCode,
        {
          tenantId: this.tenantId,
          userId: this.userId,
          recoveryWriteFailureCode: executionWriteError?.code || null
        }
      );
      if (!cancellation?.cancellationRequested) {
        throw Object.assign(new Error('Execution recovery block could not be persisted through cancellation fallback'), {
          code: 'APPROVAL_RECOVERY_BLOCK_PERSIST_FAILED',
          executionId
        });
      }
      persisted = true;
    } else if (!persisted && executionId && typeof this.persistence?.executions?.requestCancellation === 'function') {
      const cancellation = await this.persistence.executions.requestCancellation(
        executionId,
        'approval_recovery_blocked:' + cancellationCode,
        { tenantId: this.tenantId, userId: this.userId }
      );
      persisted = Boolean(cancellation?.cancellationRequested);
    }
    if (workflowWriteError) throw workflowWriteError;
    return {
      persisted,
      writeFailureCode: executionWriteError?.code || null
    };
  }

  persistEvents(context, persistencePrincipal = null) {
    return this.persistenceCoordinator.persistEvents(context, persistencePrincipal);
  }

  async persistExecution(context, mode = 'update', persistencePrincipal = null) {
    return this.persistenceCoordinator.persistExecution(context, mode, persistencePrincipal);
  }

  async checkpoint(context, mode = 'update', reason = 'runtime_checkpoint', persistencePrincipal = null) {
    return this.persistenceCoordinator.checkpoint(context, mode, reason, persistencePrincipal);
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
    this.requirePersistenceCapability('execution.resumeLease');
    const durableExecution = typeof this.persistence?.executions?.findById === 'function'
      ? await this.persistence.executions.findById(executionId, {
        tenantId: this.tenantId,
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      })
      : null;
    const blockedWorkflow = await this.workflowExecutionCoordinator.findApprovalBlockedWorkflow?.(
      executionId,
      persistencePrincipal
    );
    if (durableExecution?.metadata?.recovery?.status === 'recovery_blocked' ||
        String(durableExecution?.cancellationReason || '').startsWith('approval_recovery_blocked:') ||
        blockedWorkflow?.metadata?.recovery?.status === 'recovery_blocked') {
      throw Object.assign(new Error('Execution is durably blocked from approval recovery'), {
        code: 'APPROVAL_RECOVERY_BLOCKED',
        executionId,
        reason: durableExecution?.metadata?.recovery?.reason?.code ||
          blockedWorkflow?.metadata?.recovery?.reason?.code || 'APPROVAL_RECOVERY_BLOCKED'
      });
    }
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
    this.requirePersistenceCapability('execution.cancellation');
    if (!this.persistence?.executions?.requestCancellation) {
      throw Object.assign(new Error('Durable execution cancellation storage is required'), {
        code: 'EXECUTION_CANCELLATION_STORAGE_REQUIRED'
      });
    }
    if (!executionId) {
      throw Object.assign(new Error('executionId is required'), { code: 'EXECUTION_ID_REQUIRED' });
    }

    let requested = await this.persistence.executions.requestCancellation(
      executionId,
      reason,
      { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }
    );

    if (!requested) {
      throw Object.assign(new Error(`Execution not found: ${executionId}`), {
        code: 'EXECUTION_NOT_FOUND'
      });
    }

    if (requested.metadata?.recovery?.status === 'recovery_blocked' && typeof this.persistence.executions.update === 'function') {
      requested = await this.persistence.executions.update(executionId, {
        metadata: {
          ...(requested.metadata || {}),
          recovery: {
            ...requested.metadata.recovery,
            status: 'cancel_requested',
            cancellationRequestedAt: new Date().toISOString()
          }
        }
      }, { tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) }) || requested;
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

  async listExecutionSummaries({ limit = 50, offset = 0, persistencePrincipal = null } = {}) {
    if (!this.persistence?.executions?.findAll) {
      throw Object.assign(new Error('Durable execution storage is required for history'), {
        code: 'EXECUTION_STORAGE_REQUIRED'
      });
    }
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 10000)) : 0;
    let total;
    let page;
    if (typeof this.persistence.executions.findPage === 'function') {
      const result = await this.persistence.executions.findPage({
        tenantId: this.tenantId,
        limit: boundedLimit,
        offset: boundedOffset,
        ...(persistencePrincipal ? { persistencePrincipal } : {})
      });
      total = result.total;
      page = result.executions;
    } else {
      const executions = await this.persistence.executions.findAll({ tenantId: this.tenantId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      const ordered = executions.sort((a, b) =>
        Date.parse(b.updatedAt || b.startedAt || 0) - Date.parse(a.updatedAt || a.startedAt || 0)
      );
      total = ordered.length;
      page = ordered.slice(boundedOffset, boundedOffset + boundedLimit);
    }
    return {
      total,
      limit: boundedLimit,
      offset: boundedOffset,
      executions: page.map(execution => ({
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
              {
                tenantId: options.tenantId || this.tenantId,
                userId: this.userId,
                ...(options.persistencePrincipal ? { persistencePrincipal: options.persistencePrincipal } : {})
              }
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
    const pending = await this.approvalService.listPending({ tenantId: this.tenantId, limit: boundedLimit, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
    const ownerUserId = persistencePrincipal?.ownerId || this.userId;
    const blocked = typeof this.persistence?.executions?.findAll === 'function'
      ? await this.persistence.executions.findAll({
          tenantId: this.tenantId,
          ...(ownerUserId ? { userId: ownerUserId } : {}),
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        })
      : [];
    const blockedWorkflows = typeof this.workflowRepository?.findAll === 'function'
      ? await this.workflowRepository.findAll({
          tenantId: this.tenantId,
          ...(ownerUserId ? { userId: ownerUserId } : {}),
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        })
      : [];
    const blockedItems = (Array.isArray(blocked) ? blocked : [])
      .filter(execution => (
        execution?.metadata?.recovery?.status === 'recovery_blocked' ||
        String(execution?.cancellationReason || '').startsWith('approval_recovery_blocked:')
      ) && !['completed', 'failed', 'cancelled'].includes(String(execution.status || '').toLowerCase()))
      .map(execution => ({
        executionId: String(execution.executionId || execution.id),
        tool: execution.tool || 'غير محددة',
        capability: 'recovery',
        recoveryBlocked: true,
        recoveryReason: execution.metadata?.recovery?.reason?.code ||
          String(execution.cancellationReason || '').slice('approval_recovery_blocked:'.length) ||
          'APPROVAL_RESUME_RECOVERY_FAILED',
        recoveryWriteFailureCode: execution.metadata?.approvalRecoveryWriteFailureCode || null,
        summary: null
      }));
    const workflowBlockedItems = (Array.isArray(blockedWorkflows) ? blockedWorkflows : [])
      .filter(workflow => workflow?.metadata?.recovery?.status === 'recovery_blocked')
      .map(workflow => ({
        executionId: String(workflow.metadata?.approvalExecutionId || workflow.metadata?.executionId || workflow.workflowId),
        tool: 'غير محددة',
        capability: 'recovery',
        recoveryBlocked: true,
        recoveryReason: workflow.metadata.recovery.reason?.code || 'APPROVAL_RESUME_RECOVERY_FAILED',
        summary: null
      }));
    const seen = new Set((Array.isArray(pending) ? pending : []).map(item => String(item.executionId || '')));
    for (const item of blockedItems) seen.add(item.executionId);
    const visibleRecoveryReasons = new Set([
      ...blockedItems.map(item => item.recoveryReason),
      ...workflowBlockedItems.map(item => item.recoveryReason)
    ]);
    const recoveryDiagnostic = this.approvalRecoveryFailure &&
      !visibleRecoveryReasons.has(this.approvalRecoveryFailure)
      ? [{
          executionId: 'runtime-recovery-diagnostic',
          tool: 'استعادة الموافقات',
          capability: 'recovery',
          recoveryBlocked: true,
          recoveryReason: this.approvalRecoveryFailure,
          summary: null
        }]
      : [];
    return [
      ...(Array.isArray(pending) ? pending : []),
      ...blockedItems,
      ...workflowBlockedItems.filter(item => !seen.has(item.executionId)),
      ...recoveryDiagnostic
    ].slice(0, boundedLimit);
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

  async getExecutionStatus(executionId, { persistencePrincipal = null } = {}) {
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

    return {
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
