'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProviderCatalog = require('../../src/core/model/provider-catalog');
const ProviderConsentPolicy = require('../../src/core/model/provider-consent-policy');
const ModelRouter = require('../../src/core/model/model-router');
const ExternalProviderAdapter = require('../../src/infrastructure/model/external-provider.adapter');
const TransientCredentialVault = require('../../src/infrastructure/security/transient-credential-vault');
const { testExecutionOptions } = require('../helpers/execution-principal');
const AgentService = require('../../src/application/agent/agent.service');

function createFailingRouter() {
  const records = [];
  const repository = {
    read: () => records.map(record => ({ ...record })),
    write: value => { records.splice(0, records.length, ...value.map(record => ({ ...record }))); }
  };
  const consentPolicy = new ProviderConsentPolicy({ repository });
  consentPolicy.grant(ProviderCatalog.get('openai'));
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
  let fetchCalls = 0;
  const adapter = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'),
    credentialVault: vault,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new TypeError('UPSTREAM_SECRET_SENTINEL');
    }
  });
  const router = new ModelRouter({ providers: [adapter], policy: () => true, consentGate: consentPolicy });
  return { router, vault, get fetchCalls() { return fetchCalls; } };
}

test('adapter error contains no upstream message, model name, or credential', async () => {
  const fixture = createFailingRouter();
  await assert.rejects(() => fixture.router.complete({
    messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED' &&
    !error.message.includes('UPSTREAM_SECRET_SENTINEL') &&
    !error.message.includes('gpt-5.6-sol') &&
    !error.message.includes('TEST-SECRET-NOT-REAL'));
  assert.equal(fixture.fetchCalls, 1);
  fixture.vault.clear();
});

test('final answer writer persists unavailable after upstream failure without leaking provider details', async () => {
  const fixture = createFailingRouter();
  const records = new Map();
  const idempotency = {
    async findByKey(key) { return records.get(key) || null; },
    async begin(args) {
      const record = { ...args, key: args.operationId, status: 'running', result: null };
      records.set(args.operationId, record);
      return { created: true, key: args.operationId, record };
    },
    async complete(key, result) {
      const record = [...records.values()].find(item => item.key === key);
      record.status = 'completed';
      record.result = result;
      return record;
    }
  };
  const execution = {
    executionId: 'task-secret-redaction',
    tenantId: 'tenant-a',
    userId: 'owner',
    status: 'completed',
    input: 'Summarize this task',
    result: { summary: 'safe execution evidence' }
  };
  const runtime = {
    tenantId: 'tenant-a',
    userId: 'owner',
    persistence: {
      idempotency,
      executions: { async findById() { return execution; } }
    },
    async getExecutionStatus() { return { executionId: execution.executionId, status: 'completed' }; },
    agentOrchestrator: { async completeModel(request) { return fixture.router.complete(request); } }
  };
  const service = new AgentService(runtime);
  const answer = await service.getFinalAnswer(execution.executionId, testExecutionOptions(runtime));
  assert.deepEqual(answer, { text: null, status: 'unavailable' });
  assert.equal(JSON.stringify(answer).includes('UPSTREAM_SECRET_SENTINEL'), false);
  assert.equal(JSON.stringify(answer).includes('TEST-SECRET-NOT-REAL'), false);
  assert.equal(JSON.stringify([...records.values()]).includes('UPSTREAM_SECRET_SENTINEL'), false);
  assert.equal(fixture.fetchCalls, 1);
  fixture.vault.clear();
});
