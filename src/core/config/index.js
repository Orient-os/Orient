const path = require('path');
const version = require('../version');
const { assertLocalHttpHost } = require('./local-bind-policy');

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function answerOnlyEnabled(value) {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw Object.assign(new Error('ORIENT_ANSWER_ONLY_ENABLED must be 0 or 1'), { code: 'ANSWER_ONLY_CONFIG_INVALID' });
}

const config = Object.freeze({
  answerOnlyEnabled: answerOnlyEnabled(process.env.ORIENT_ANSWER_ONLY_ENABLED),
  port: positiveInteger(process.env.PORT, 8080),
  host: assertLocalHttpHost(process.env.HOST || '127.0.0.1'),
  nodeEnv: process.env.NODE_ENV || 'development',
  persistenceMode: process.env.ORIENT_PERSISTENCE || 'json',
  persistenceProfile: process.env.ORIENT_PERSISTENCE_PROFILE || (process.env.ORIENT_PERSISTENCE === 'postgres' ? 'postgres' : 'local'),
  enabledPersistenceCapabilities: process.env.ORIENT_PERSISTENCE_CAPABILITIES === undefined
    ? []
    : process.env.ORIENT_PERSISTENCE_CAPABILITIES.split(',').map(value => value.trim()).filter(Boolean),
  databaseUrl: process.env.ORIENT_DATABASE_URL || process.env.DATABASE_URL || '',
  databasePoolMax: positiveInteger(process.env.ORIENT_DATABASE_POOL_MAX, 10),
  databaseIdleTimeoutMs: positiveInteger(process.env.ORIENT_DATABASE_IDLE_TIMEOUT_MS, 30000),
  databaseConnectionTimeoutMs: positiveInteger(process.env.ORIENT_DATABASE_CONNECTION_TIMEOUT_MS, 5000),
  defaultTenantId: process.env.ORIENT_TENANT_ID || 'local',
  dataFile: path.join(__dirname, '../../../data/memories.json'),
  agentDataDirectory: path.join(__dirname, '../../../data/agent'),
  maxInputChars: positiveInteger(process.env.ORIENT_MAX_INPUT_CHARS, 100000),
  maxToolInputChars: positiveInteger(process.env.ORIENT_MAX_TOOL_INPUT_CHARS, 50000),
  maxQueueDepth: positiveInteger(process.env.ORIENT_MAX_QUEUE_DEPTH, 1000),
  workflowDispatchWindow: positiveInteger(process.env.ORIENT_WORKFLOW_DISPATCH_WINDOW, 2),
  workflowAgingQuantumMs: positiveInteger(process.env.ORIENT_WORKFLOW_AGING_QUANTUM_MS, 30000),
  maxWorkflowRetries: Number.isInteger(Number(process.env.ORIENT_MAX_WORKFLOW_RETRIES))
    && Number(process.env.ORIENT_MAX_WORKFLOW_RETRIES) >= 0
    ? Number(process.env.ORIENT_MAX_WORKFLOW_RETRIES)
    : 2,
  workflowLeaseMs: positiveInteger(process.env.ORIENT_WORKFLOW_LEASE_MS, 30000),
  shutdownGraceMs: positiveInteger(process.env.ORIENT_SHUTDOWN_GRACE_MS, 10000),
  modelProvider: process.env.ORIENT_MODEL_PROVIDER || 'none',
  ollamaBaseUrl: process.env.ORIENT_OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
  ollamaModel: process.env.ORIENT_OLLAMA_MODEL || 'llama3.2:3b',
  ollamaTimeoutMs: positiveInteger(process.env.ORIENT_OLLAMA_TIMEOUT_MS, 60000),
  appName: 'ORIENT',
  version
});

module.exports = config;
