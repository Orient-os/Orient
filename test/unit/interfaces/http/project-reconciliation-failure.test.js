'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const createAgentRoutes = require('../../../../src/interfaces/http/routes/agent.routes');
const AppError = require('../../../../src/core/errors/AppError');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

const owner = createPersistencePrincipal({ tenantId: 'tenant', userId: 'owner', role: 'owner', sessionId: 'session' });
const id = 'execution-fixture';
const unknown = { kind: 'unknown' };
const rawError = 'private conflict path and contents';
function response() {
  return { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
}

for (const code of ['IDEMPOTENCY_RECONCILIATION_CONFLICT', 'IDEMPOTENCY_OPERATION_UNKNOWN']) {
  test(code + ': map only classified durable owner failure to safe project response', async t => {
    for (const [label, status, expected] of [
      ['matching failure', { executionId: id, status: 'failed', projectOutcome: unknown }, 409],
      ['not terminal', { executionId: id, status: 'running', projectOutcome: unknown }, 503],
      ['wrong ID', { executionId: 'other', status: 'failed', projectOutcome: unknown }, 503],
      ['wrong classification', { executionId: id, status: 'failed', projectOutcome: { kind: 'rolled_back' } }, 503],
      ['no durable status', null, 503]
    ]) {
      await t.test(label, async () => {
        const error = Object.assign(new AppError(rawError, 409, code), {
          executionId: id, projectOutcome: unknown
        });
        const routes = createAgentRoutes({
          resumeExecution: async () => { throw error; },
          getExecutionStatus: async (executionId, options) => {
            assert.equal(executionId, id);
            assert.equal(options.persistencePrincipal, owner);
            return status;
          }
        });
        const res = response();
        await routes.resume({}, res, id, {}, null, owner);
        assert.equal(res.status, expected);
        assert.equal(res.body.retryable, false);
        assert.equal(res.body.code, expected === 409 ? 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' : 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
        assert.deepEqual(res.body.task, expected === 409 ? { id, status: 'failed', projectOutcome: unknown } : undefined);
        assert.ok(!JSON.stringify(res.body).includes(rawError));
        assert.equal(error.code, code);
      });
    }
  });

  test(code + ': unrelated unclassified error preserves existing route handling', async () => {
    const error = new AppError(rawError, 409, code);
    const routes = createAgentRoutes({
      resumeExecution: async () => { throw error; },
      getExecutionStatus: async () => assert.fail('unclassified error must not query durable status')
    });
    await assert.rejects(() => routes.resume({}, response(), id, {}, null, owner), e => e === error);
  });
}

test('unconfirmed project persistence never exposes a candidate or reports retryable success', async () => {
  const error = Object.assign(new AppError(rawError, 503, 'STATUS_UNCONFIRMED'), {
    confirmation: 'STATUS_UNCONFIRMED', recoveryRequired: true
  });
  const routes = createAgentRoutes({
    resumeExecution: async () => { throw error; },
    getExecutionStatus: async () => assert.fail('no projection of unconfirmed results')
  });
  const res = response();
  await routes.resume({}, res, id, {}, null, owner);
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
  assert.equal(res.body.retryable, false);
  assert.equal(res.body.task, undefined);
  assert.ok(!JSON.stringify(res.body).includes(rawError));
});
