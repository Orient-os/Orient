const fs = require('node:fs');
const ActionAuditLedger = require('./src/infrastructure/security/action-audit-ledger');
const path = require('node:path');
const config = require('./src/core/config');
const logger = require('./src/core/logging/logger');
const { isUnsandboxedExecutionEnabled } =
  require('./src/core/agent/project-builder/workspace/unsandboxed-execution-policy');

const unsandboxedExecution = isUnsandboxedExecutionEnabled();

const JsonMemoryRepository =
  require('./src/infrastructure/memory/json-memory.repository');

const MemoryService =
  require('./src/application/memory/memory.service');
const MemoryAuditRepository =
  require('./src/infrastructure/memory/memory-audit.repository');
const MemoryTransactionCoordinator =
  require('./src/infrastructure/memory/memory-transaction-coordinator');
const JsonAccessAuditRepository =
  require('./src/infrastructure/security/json-access-audit.repository');
const OwnerIdentityService =
  require('./src/core/security/owner-identity-service');
const OwnerIdentityRuntimeAdapter =
  require('./src/core/security/owner-identity-runtime-adapter');
const OwnerMetricsService =
  require('./src/application/owner/owner-metrics.service');
const { createOwnerServer } = require('./server');

const AgentRegistry =
  require('./src/core/agent/boundary/agent-registry');
const AgentInvocationService =
  require('./src/core/agent/invocation/agent-invocation-service');
const { registerDefaultAgents } =
  require('./src/core/agent/catalog/default-agents');
const MemoryAccessPolicy =
  require('./src/core/memory/memory-access-policy');

const ToolRegistry =
  require('./src/core/tools/tool.registry');

const PlannerService =
  require('./src/application/planner/planner.service');

const createMemoryTools =
  require('./src/application/tools/memory.tools');
const ProjectBuilderAgent =
  require('./src/core/agent/project-builder/project-builder-agent');

const createWorkspaceTools =
  require('./src/application/tools/workspace.tools');
const createProjectTools =
  require('./src/application/tools/project.tools');
const ProjectOperationReceiptStore =
  require('./src/infrastructure/execution/project-operation-receipt-store');

const OrientRuntime =
  require('./src/core/runtime/orient-runtime');

const cleanupStartupFailure =
  require('./src/core/runtime/startup-failure-cleanup');

const AgentService =
  require('./src/application/agent/agent.service');

const ObservationBus =
  require('./src/core/agent/observation/observation-bus');

const AgentEventStore =
  require('./src/core/agent/observation/agent-event-store');

const AgentEventPublisher =
  require('./src/core/agent/observation/agent-event-publisher');

const EventStoreSubscriber =
  require('./src/core/agent/observation/event-store-subscriber');

const CapabilityRegistry =
  require('./src/core/agent/capability/capability-registry');

const CapabilityMapper =
  require('./src/core/agent/capability/capability-mapper');

const registerDefaultCapabilities =
  require('./src/core/agent/capability/default-capabilities');

const registerDefaultToolCapabilities =
  require('./src/core/agent/capability/default-tool-capabilities');

const CapabilityPolicy =
  require('./src/core/agent/policy/capability-policy');

const AuthorizationService =
  require('./src/core/agent/authorization/authorization-service');
const CapabilityGovernance =
  require('./src/core/agent/capability/capability-governance');

const createPersistence =
  require('./src/infrastructure/persistence/persistence-factory');

const { OwnerWorkProfileStore } =
  require('./src/infrastructure/persistence/owner-work-profile-store');

const { OwnerChatConversationStore } =
  require('./src/infrastructure/persistence/owner-chat-conversation-store');


const AgentOrchestrator =
  require('./src/core/agent/orchestrator/agent-orchestrator');
const ModelRouter =
  require('./src/core/model/model-router');
const ModelRoutingPolicy =
  require('./src/core/model/model-routing-policy');
const ProviderConsentPolicy =
  require('./src/core/model/provider-consent-policy');
const ProviderConsentRepository =
  require('./src/infrastructure/persistence/json/provider-consent.repository');
const ProviderCatalog =
  require('./src/core/model/provider-catalog');
const ExternalProviderAdapter =
  require('./src/infrastructure/model/external-provider.adapter');
const { createCredentialVault } =
  require('./src/infrastructure/security/credential-vault-factory');
const createProviderRoutes =
  require('./src/interfaces/http/routes/provider.routes');
const OllamaProvider =
  require('./src/infrastructure/model/ollama.provider');

const DecisionEngine =
  require('./src/core/agent/decision/decision-engine');

const RecoveryEngine =
  require('./src/core/agent/recovery/recovery-engine');

const PlanValidator =
  require('./src/core/planning/validation/plan-validator');

const Replanner =
  require('./src/core/planning/replanning/replanner');

const createMemoryRoutes =
  require('./src/interfaces/http/routes/memory.routes');

const createAgentRoutes =
  require('./src/interfaces/http/routes/agent.routes');

const createServer =
  require('./src/interfaces/http/server');
const BrowserRuntimeGateway = require('./src/interfaces/http/browser-runtime-gateway');
const { parseBrowserRuntimeOrigin } = require('./src/interfaces/http/browser-runtime-origin-policy');

const browserRuntimeOrigin = parseBrowserRuntimeOrigin(process.env.ORIENT_BROWSER_RUNTIME_ORIGIN);
if (browserRuntimeOrigin && ((process.env.HOST ?? '127.0.0.1') !== '127.0.0.1' || config.port !== 8080)) {
  throw new Error('Browser Runtime pairing requires HOST=127.0.0.1 and PORT=8080');
}
const browserRuntimeGateway = browserRuntimeOrigin
  ? new BrowserRuntimeGateway({ allowedOrigin: browserRuntimeOrigin })
  : null;

// Resolve owner storage and acquire the shared process barrier before any
// persistence adapter, journal recovery, repository migration, or owner store.
const { resolveOwnerDataRoot } = require('./src/core/config/owner-data-root');
const { acquireMaintenanceLock } = require('./src/infrastructure/backup/maintenance-lock');
const websiteDataDir = resolveOwnerDataRoot({ repoRoot: __dirname });
const maintenanceLock = acquireMaintenanceLock({ repoRoot: __dirname, kind: 'runtime' });
const answerOnlySessionEnabled=config.answerOnlyEnabled===true && process.platform==='linux' && ['json','sqlite'].includes(config.persistenceMode);
// The store is opened once, only by an explicitly authenticated initialize
// operation. GETs and flag-off boot must never create or recover history.
let userConversationStore=null, userChatStopping=false;
const userChatLifecycle=answerOnlySessionEnabled?require('./src/core/answer-only/user-chat-lifecycle').createUserChatLifecycle({tenantId:config.defaultTenantId}):null;
function accessUserConversationStore(initialize=false) {
  if(!answerOnlySessionEnabled||userChatStopping)return null;
  if(!userConversationStore&&initialize){
    const {openConversationStore}=require('./src/infrastructure/persistence/conversations/conversation-store');
    userConversationStore=openConversationStore({repoRoot:__dirname,maintenanceLock,engine:config.persistenceMode,schemaVersion:3});
  }
  return userConversationStore;
}
const { runStartupRecoveryGate } = require('./src/infrastructure/backup/startup-recovery-gate');
runStartupRecoveryGate({
  repoRoot: __dirname,
  config,
  ownerDataRoot: websiteDataDir,
  persistenceMode: config.persistenceMode
});

// Select the persistence adapter before constructing memory services so the
// configured SQLite mode is the actual source of memory and audit data.
// Persistence adapter was initialized before memory service composition.
// Initialize the configured adapter before composing memory services.
const actionAudit = new ActionAuditLedger(ActionAuditLedger.runtimeFile({
  projectRoot: __dirname,
  ownerDataRoot: websiteDataDir
}));
const persistenceRuntime = createPersistence(config, {
  onIdentityConflict(diagnostic) {
    void actionAudit.record({ type: 'persistence.identity-conflict', ...diagnostic }).catch(() => {
      logger.error('Persistence identity conflict audit failed', { code: 'ACTION_AUDIT_UNAVAILABLE' });
    });
  }
});
const persistence = persistenceRuntime.adapter;

const sqliteMemoryEnabled = config.persistenceMode === 'sqlite' &&
  persistence.memory && persistence.memoryAudit &&
  persistence.memoryTransactionCoordinator;

const memoryAuditFile = path.join(config.agentDataDirectory, 'memory-audit.json');
const memoryTransactionCoordinator = sqliteMemoryEnabled
  ? persistence.memoryTransactionCoordinator
  : new MemoryTransactionCoordinator({
      memoryFile: config.dataFile,
      auditFile: memoryAuditFile,
      journalFile: path.join(config.agentDataDirectory, 'memory-transaction-journal.json')
    });

// The startup gate already recovered JSON journals before adapter creation.
// SQLite has no JSON journal to recover here; its adapter-owned transaction/WAL
// coordinator must still run after adapter creation and before repositories compose.
if (sqliteMemoryEnabled) memoryTransactionCoordinator.recover();

const repository = sqliteMemoryEnabled
  ? persistence.memory
  : new JsonMemoryRepository(config.dataFile);

const agentRegistry =
  new AgentRegistry();

registerDefaultAgents(agentRegistry);

const memoryAccessPolicy =
  new MemoryAccessPolicy({
    agentRegistry
  });

const agentInvocationService =
  new AgentInvocationService({
    agentRegistry
  });

const memoryAuditRepository = sqliteMemoryEnabled
  ? persistence.memoryAudit
  : new MemoryAuditRepository(memoryAuditFile);

const accessAuditRepository =
  new JsonAccessAuditRepository(
    require('path').join(config.agentDataDirectory, 'access-audit.jsonl')
  );
const ownerActivityRepository =
  new JsonAccessAuditRepository(
    path.join(websiteDataDir, 'server-activity.jsonl'),
    { maxFileBytes: 5 * 1024 * 1024, maxArchives: 3 }
  );

const ownerBootstrapPassword = process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD || process.env.ORIENT_OWNER_PASSWORD;
const ownerEmail = process.env.ORIENT_OWNER_EMAIL?.trim() || undefined;
const ownerStateFile = path.join(websiteDataDir, 'owner.json');
let ownerWorkProfileStore;
let ownerChatConversationStore;
if (!fs.existsSync(ownerStateFile) && !ownerBootstrapPassword) {
  throw new Error('First-run owner setup requires ORIENT_OWNER_BOOTSTRAP_PASSWORD. Set it in the protected environment before starting ORIENT.');
}
const ownerIdentityService = new OwnerIdentityService({
  // Keep the website's established state path so legacy owner credentials and
  // public accounts are migrated in place rather than silently abandoned.
  stateFile: require('path').join(websiteDataDir, 'owner.json'),
  bootstrapPassword: ownerBootstrapPassword,
  ownerEmail,
  onPasswordChanged: () => revokePairedAccount('owner', 'owner')
});
const ownerAuthService = new OwnerIdentityRuntimeAdapter({ identity: ownerIdentityService });
const website = createOwnerServer({
  earlyUserSessionRevocation: answerOnlySessionEnabled,
  userChatLifecycle,
  onUserPairingRevoked: userId => revokePairedAccount('user', userId),
  dataDir: websiteDataDir,
  identity: ownerAuthService,
  activityAudit: ownerActivityRepository,
  log: () => {}
});
const ownerMetricsService = new OwnerMetricsService({
  getAccountMetrics: options => website.getAccountMetrics(options),
  getActivityMetrics: options => ownerActivityRepository.getMetricsSnapshot(options)
});
if (ownerIdentityService.createdBootstrap) {
  // The configured bootstrap secret is never written to logs or stdout.
  ownerIdentityService.consumeBootstrapPassword();
  console.error('ORIENT owner identity initialized for Admin. Change the configured bootstrap password after first sign-in.');
}

const memoryService =
  new MemoryService(repository, {
    memoryAccessPolicy,
    defaultScope: 'personal',
    auditRepository: memoryAuditRepository,
    transactionCoordinator: memoryTransactionCoordinator
  });

async function revokePairedAccount(role, userId) {
  if (!browserRuntimeGateway?.revokeAccount(config.defaultTenantId, role, userId)) return;
  try {
    await actionAudit.record({ type: 'action.succeeded', tool: 'browser-runtime.session-revoked' });
  } catch {
    logger.error('Browser Runtime revocation audit failed', { code: 'ACTION_AUDIT_UNAVAILABLE' });
  }
}

const toolRegistry =
  new ToolRegistry({ actionAudit });

const planner =
  new PlannerService({ toolRegistry });

const memoryTools =
  createMemoryTools(memoryService);

const projectBuilderAgent = new ProjectBuilderAgent({
  projectRoot: __dirname,
  policy: {
    allowRead: true,
    allowWrite: true,
    allowCommands: false,
    allowGit: false,
    maxOutput: 30000
  }
});
const workspaceTools = createWorkspaceTools(projectBuilderAgent);
const projectOperationReceiptStore = new ProjectOperationReceiptStore({
  directory: path.join(config.agentDataDirectory, 'project-operation-receipts')
});
const projectTools = createProjectTools({
  projectRoot: __dirname,
  policy: {
    allowRead: true,
    allowWrite: true,
    allowCommands: false,
    allowGit: false,
    maxOutput: 30000
  },
  operationReceiptStore: projectOperationReceiptStore
});

// Prefer the explicitly governed project tools over the legacy workspace
// aliases with the same names. Registry registration remains startup-only.
const projectToolNames = new Set(projectTools.map(tool => tool.name));
const uniqueWorkspaceTools = workspaceTools.filter(tool => !projectToolNames.has(tool.name));

for (const tool of [...memoryTools, ...uniqueWorkspaceTools, ...projectTools]) {
  toolRegistry.register(tool);
}

// Tool registration is a startup-only operation. Seal the production registry
// before the runtime is constructed so later code cannot add executable tools.
toolRegistry.seal();

const observationBus =
  new ObservationBus();

const eventStore =
  new AgentEventStore();

memoryAuditRepository.setEventSink(
  (event) => eventStore.append(event)
);

const eventPublisher =
  new AgentEventPublisher(
    observationBus
  );

const eventStoreSubscriber =
  new EventStoreSubscriber({
    observationBus,
    eventStore
  });

eventStoreSubscriber.start();

const capabilityRegistry =
  new CapabilityRegistry();

registerDefaultCapabilities(
  capabilityRegistry
);

const capabilityMapper =
  new CapabilityMapper();

registerDefaultToolCapabilities(
  capabilityMapper
);

const capabilityPolicy =
  new CapabilityPolicy({
    capabilityRegistry
  });

const authorizationService =
  new AuthorizationService({
    capabilityMapper,
    capabilityPolicy
  });

const capabilityGovernance =
  new CapabilityGovernance({
    capabilityMapper,
    capabilityRegistry,
    agentRegistry
  });

const decisionEngine =
  new DecisionEngine();

const recoveryEngine =
  new RecoveryEngine();

const planValidator =
  new PlanValidator({
    maxSteps: 5,
    toolRegistry
  });

const replanner =
  new Replanner({
    maxReplans: 3
  });

const modelRoutingPolicy =
  new ModelRoutingPolicy({
    agentRegistry,
    allowRemote: true
  });

const providerConsentRepository = new ProviderConsentRepository(
  path.join(config.agentDataDirectory, 'provider-consent.json')
);
const providerConsentPolicy = new ProviderConsentPolicy({
  repository: providerConsentRepository
});

const providerCatalog = ProviderCatalog.list();
const ProviderModelStore = createProviderRoutes.ProviderModelStore;
const providerModelStore = new ProviderModelStore({
  filePath: path.join(config.agentDataDirectory, 'provider-models.json'),
  catalog: providerCatalog
});
const credentialVault = createCredentialVault({
  allowedProviderIds: providerCatalog.map(provider => provider.id)
});

const modelRouter =
  new ModelRouter({
    policy: modelRoutingPolicy.asFunction(),
    consentGate: providerConsentPolicy
  });

if (config.modelProvider === 'ollama') {
  modelRouter.register(new OllamaProvider({
    baseUrl: config.ollamaBaseUrl,
    model: config.ollamaModel,
    timeoutMs: config.ollamaTimeoutMs
  }));
}

for (const provider of providerCatalog) {
  modelRouter.register(new ExternalProviderAdapter({ provider, credentialVault, modelStore: providerModelStore }));
}

const providerRoutes = createProviderRoutes({
  catalog: ProviderCatalog,
  consentPolicy: providerConsentPolicy,
  credentialVault,
  modelRouter,
  modelStore: providerModelStore
});

const agentOrchestrator =
  new AgentOrchestrator({
    planner,
    planValidator,
    replanner,
    decisionEngine,
    recoveryEngine,
    eventPublisher,
    modelRouter
  });

// The configured persistence adapter was initialized before memory composition.

// PostgreSQL mode stores the owner work profile in the same durable database;
// JSON mode retains the restrictive local file-backed implementation.
ownerWorkProfileStore = persistence.ownerProfile || new OwnerWorkProfileStore({
  filePath: path.join(websiteDataDir, 'owner-work-profile.json')
});

// PostgreSQL deployments use the transactional repository backed by the same
// persistence pool and lifecycle; JSON deployments retain the local file store.
ownerChatConversationStore = persistence.ownerChat || new OwnerChatConversationStore({
  filePath: path.join(websiteDataDir, 'owner-chat-conversation.json')
});

const runtime =
  new OrientRuntime({
    toolRegistry,
    actionAudit,
    agentOrchestrator,
    authorizationService,
    persistence,
    tenantId: config.defaultTenantId,
    userId: 'owner',
    maxQueueDepth: config.maxQueueDepth,
    workflowDispatchWindow: config.workflowDispatchWindow,
    workflowAgingQuantumMs: config.workflowAgingQuantumMs,
    maxRetries: config.maxWorkflowRetries,
    leaseDurationMs: config.workflowLeaseMs,
    maxInputChars: config.maxInputChars,
    maxToolInputChars: config.maxToolInputChars,
    agentRegistry,
    agentInvocationService,
    capabilityGovernance,
    approvalDecisionAuthorizer: ({ actorId }) => ownerAuthService.isActiveSession(actorId),
    ownerSessionAuthorizer: sessionId => ownerAuthService.isActiveSession(sessionId),
    deferPersistenceStartup: true,
    persistenceCapabilities: persistenceRuntime.resolvedCapabilities,
    credentialVault
  });

const agentService =
  new AgentService(runtime);

const memoryRoutes =
  createMemoryRoutes(
    memoryService,
    config
  );

async function persistOwnerFinalAnswer(executionId, persistencePrincipal = null) {
  if (typeof executionId !== 'string' || !executionId) return;
  try {
    const status = await agentService.getExecutionStatus(executionId);
    if (status.status !== 'completed') return;
    const answer = await agentService.getFinalAnswer(executionId);
    if (typeof answer?.text !== 'string' || !answer.text.trim()) return;
    const safeExecutionId = executionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    await ownerChatConversationStore.appendAssistantForTask({
      id: 'assistant-' + safeExecutionId,
      role: 'assistant',
      content: answer.text,
      taskId: executionId
    }, persistencePrincipal);
  } catch (error) {
    logger.error('Owner chat final answer persistence failed', {
      code: error?.code || 'OWNER_CHAT_ANSWER_WRITE_FAILED'
    });
  }
}

const agentRoutes =
  createAgentRoutes(agentService, {
    async onTaskCreated({ executionId, messageId, persistencePrincipal }) {
      try {
        await ownerChatConversationStore.attachTaskId(messageId, executionId, persistencePrincipal);
      } catch (error) {
        logger.error('Owner chat task linkage failed', {
          code: error?.code || 'OWNER_CHAT_TASK_LINK_FAILED'
        });
      }
      // Persist immediately when task execution already completed, rather than
      // relying exclusively on a connected browser polling the response route.
      await persistOwnerFinalAnswer(executionId, persistencePrincipal);
    },
    async onFinalAnswer({ executionId, text, persistencePrincipal }) {
      if (typeof text !== 'string' || !text.trim()) return;
      const safeExecutionId = String(executionId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
      try {
        await ownerChatConversationStore.appendAssistantForTask({
          id: 'assistant-' + safeExecutionId,
          role: 'assistant',
          content: text,
          taskId: executionId
        }, persistencePrincipal);
      } catch (error) {
        logger.error('Owner chat final answer persistence failed', {
          code: error?.code || 'OWNER_CHAT_ANSWER_WRITE_FAILED'
        });
      }
    }
  });

const server =
  createServer({
    memoryRoutes,
    agentRoutes,
    accessAudit: accessAuditRepository,
    actionAudit,
    activityAudit: ownerActivityRepository,
    ownerAuth: ownerAuthService,
    ownerMetrics: ownerMetricsService,
    ownerProfile: ownerWorkProfileStore,
    providerRoutes,
    ownerChatStore: ownerChatConversationStore,
    ownerChatHistoryResolver: async (messages, persistencePrincipal) => {
      const answeredTaskIds = new Set(
        messages.filter(message => message.role === 'assistant' && message.taskId)
          .map(message => message.taskId)
      );
      const unresolved = messages.filter(message =>
        message.role === 'user' && message.taskId && !answeredTaskIds.has(message.taskId)
      ).slice(-25);
      for (const message of unresolved) {
        await persistOwnerFinalAnswer(message.taskId, persistencePrincipal);
      }
    },
    websiteHandler: website.handler,
    browserRuntimeGateway,
    browserRuntimeVersion: config.version,
    userSessionResolver: website.resolveUserSession,
    callerScopedTaskReads: ['json', 'sqlite'].includes(config.persistenceMode),
    answerOnlySessionEnabled,
    personalDraft: answerOnlySessionEnabled && process.env.ORIENT_PERSONAL_UI_ENABLED === '1'
      ? (principal, body) => runtime.preparePersonalDraft(principal, body)
      : null,
    userAnswerStoreAccess: answerOnlySessionEnabled ? accessUserConversationStore : null,
    userChatLifecycle,
    tenantId: config.defaultTenantId,
    ownerId: 'owner',
    unsandboxedExecution
  });

async function start() {
  if (unsandboxedExecution) {
    console.warn(
      'WARNING: ORIENT OS sandbox isolation is disabled by explicit opt-in. ' +
      'WorkspacePolicy and command allowlists still gate ORIENT tool access, ' +
      'but direct processes can access host resources available to the ORIENT OS account; ' +
      'OS filesystem/network isolation and OS resource limits are not provided. Unset ' +
      'ORIENT_ALLOW_UNSANDBOXED to restore fail-closed behavior.'
    );
  }
  if (typeof persistenceRuntime.verify === 'function') {
    persistenceRuntime.capabilities = persistenceRuntime.verify();
    runtime.persistenceCapabilities = persistenceRuntime.capabilities;
  }
  if (typeof persistenceRuntime.initialize === 'function') {
    await persistenceRuntime.initialize();
  }
  await accessAuditRepository.initialize();
  await runtime.start();

  server.listen(
    config.port,
    config.host,
    () => {
    logger.info(
      `${config.appName} started`,
      {
        version: config.version,
        host: config.host,
        port: config.port,
        tools: toolRegistry.list().map(
          (tool) => tool.name
        ),
        eventStore: 'READY',
        agentOrchestrator: 'READY'
      }
    );

    console.log('');
    console.log(
      `✅ ${config.appName} v${config.version} شغال`
    );
    console.log(
      `🌐 http://127.0.0.1:${config.port}`
    );
    console.log(
      `🧠 Memory Core: READY`
    );
    console.log(
      `🛠️ Tool Registry: ${toolRegistry.list().length} TOOLS`
    );
    console.log(
      `📡 Event Bus: READY`
    );
    console.log(
      `🗄️ Event Store: READY`
    );
    console.log(
      `🤖 Agent Orchestrator: READY`
    );
    console.log(
      `🤖 Agent Runtime: READY`
    );
    console.log('');
    console.log(
      'Tools:',
      toolRegistry.list()
        .map((tool) => tool.name)
        .join(', ')
    );
    console.log('');
    }
  );
}

start().catch(async (error) => {
  const diagnostic = typeof error?.toDiagnostic === 'function'
    ? error.toDiagnostic()
    : { code: error?.code || 'STARTUP_FAILED', message: error?.message || String(error) };
  const actionablePostgresSchemaFailure = diagnostic.code === 'PERSISTENCE_INITIALIZATION_FAILED' &&
    diagnostic.adapter === 'postgres' &&
    ['42501', 'PERSISTENCE_SCHEMA_NOT_INITIALIZED', 'PERSISTENCE_SCHEMA_BEHIND',
      'PERSISTENCE_SCHEMA_AHEAD', 'PERSISTENCE_SCHEMA_HISTORY_INVALID'].includes(diagnostic.actual);
  logger.error(actionablePostgresSchemaFailure
    ? 'ORIENT startup failed: ' + diagnostic.message
    : 'ORIENT startup failed', diagnostic);
  await cleanupStartupFailure({
    eventStoreSubscriber,
    runtime,
    persistenceRuntime,
    onCleanupError(stage, cleanupError) {
      logger.error('Startup cleanup stage failed', {
        stage,
        code: cleanupError?.code || 'STARTUP_CLEANUP_FAILED',
        message: cleanupError?.message || String(cleanupError)
      });
    }
  });
  try { maintenanceLock.release(); } catch (releaseError) {
    logger.error('Maintenance lock release failed', { code: releaseError?.code || 'BACKUP_LOCK_RELEASE_FAILED' });
  }
  process.exitCode = 1;
});

const shutdownInOrder = require('./src/core/runtime/shutdown-in-order');
const createProductionShutdownStages =
  require('./src/core/runtime/production-shutdown-stages');

function shutdown(signal) {
  userChatStopping=true;
  userChatLifecycle?.stopAll();
  logger.info(
    'Server shutting down',
    { signal }
  );

  const forceExit = setTimeout(() => {
    process.exit(1);
  }, config.shutdownGraceMs);
  forceExit.unref();

  // This is the same composition exercised by the shutdown integration test.
  // Production workers remain deliberately absent until safety gate #189 passes.
  void shutdownInOrder(createProductionShutdownStages({
    server,
    eventStoreSubscriber,
    stopWorkers: async () => {},
    runtime,
    persistenceRuntime,
    logger
  })).then((failures) => {
    clearTimeout(forceExit);
    try { userConversationStore?.close(); }
    catch (error) {
      // Do not release the lifetime barrier while a conversation handle
      // could still own a database connection. Exit and require safe recovery.
      logger.error('Conversation storage close failed', { code: 'CONVERSATION_STORAGE_UNAVAILABLE' });
      process.exit(1);
    }
    try { maintenanceLock.release(); } catch (error) {
      logger.error('Maintenance lock release failed', { code: error?.code || 'BACKUP_LOCK_RELEASE_FAILED' });
      failures.push({ stage: 'maintenance-lock', error });
    }
    process.exit(failures.length > 0 ? 1 : 0);
  }).catch((error) => {
    clearTimeout(forceExit);
    logger.error('Shutdown orchestration failed', {
      code: error?.code || 'SHUTDOWN_ORCHESTRATION_FAILED',
      message: error?.message || String(error)
    });
    process.exit(1);
  });
}

process.on(
  'SIGINT',
  () => shutdown('SIGINT')
);

process.on(
  'SIGTERM',
  () => shutdown('SIGTERM')
);

if (process.env.NODE_ENV === 'test' && process.env.ORIENT_TEST_COMPOSITION === '1') {
  module.exports = { server, modelRouter, providerConsentPolicy, credentialVault, runtime };
}
