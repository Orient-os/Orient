'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const {
  createPostgresTestContext, createPostgresTestPool, runPostgresCleanup, withPostgresDeadline
} = require('../helpers/postgres-test-context');
const {
  createPersistencePrincipal
} = require('../../src/infrastructure/persistence/postgres/persistence-principal');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function settle(promise) {
  return promise.then(
    value => ({ status: 'fulfilled', value }),
    reason => ({ status: 'rejected', reason })
  );
}

function describeOutcome(result) {
  if (!result) return 'not started';
  if (result.status === 'fulfilled') return 'fulfilled';
  const reason = result.reason;
  return `rejected ${reason?.code || reason?.name || 'Error'}: ${reason?.message || String(reason)}`;
}

async function waitForBlockedBackend({
  admin,
  databaseName,
  getPid,
  queryPrefix = null,
  label,
  signal,
  timeoutMs = 5000
}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason;
    const pid = getPid();
    if (pid) {
      const values = [databaseName, pid];
      let sql = `SELECT 1 FROM pg_stat_activity
        WHERE datname=$1 AND pid=$2 AND state='active' AND wait_event_type='Lock'`;
      if (queryPrefix) {
        values.push('%' + queryPrefix + '%');
        sql += ` AND query LIKE $${values.length}`;
      }
      const result = await admin.query(sql, values);
      if (result.rowCount === 1) return;
    }
    await delay(10, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('PostgreSQL schema initialization for one fixture does not deadlock another fixture workflow race', {
  timeout: 20000
}, async () => {
  const databaseName = 'orient_schema_isolation_' + randomUUID().replaceAll('-', '');
  const adminContext = createPostgresTestPool({ connectionString: process.env.DATABASE_URL });
  const { pool: admin } = adminContext;
  const target = new URL(process.env.DATABASE_URL);
  target.pathname = '/' + databaseName;
  const connectionString = target.toString();
  const contexts = [];
  const releaseWinnerGate = deferred();
  let winnerResult;
  let loserResult;
  let initializerResult;

  try {
    await admin.query('CREATE DATABASE ' + databaseName);
    const writer = await createPostgresTestContext({
      prefix: 'orient_writer',
      connectionString
    });
    contexts.push(writer);
    const initializer = await createPostgresTestContext({
      prefix: 'orient_initializer',
      connectionString
    });
    contexts.push(initializer);
    await writer.persistence.initialize();

    const tenantId = 'tenant-schema-isolation-' + randomUUID();
    const workflowId = 'workflow-schema-isolation-' + randomUUID();
    const owners = [
      createPersistencePrincipal({
        tenantId, ownerId: 'owner-a', sessionId: 'session-a'
      }),
      createPersistencePrincipal({
        tenantId, ownerId: 'owner-b', sessionId: 'session-b'
      })
    ];
    const create = owner => {
      const instance = {
        workflowId,
        tenantId,
        userId: owner.ownerId,
        state: 'QUEUED',
        updatedAt: new Date().toISOString(),
        metadata: {},
        toJSON() { return { ...this }; }
      };
      const event = (type, data) => ({
        id: randomUUID(),
        aggregateId: workflowId,
        executionId: workflowId,
        type,
        timestamp: new Date().toISOString(),
        data: { ...data, tenantId }
      });
      return writer.persistence.workflows.createWithEvents(instance, [
        event('workflow.created', { workflowId, userId: owner.ownerId }),
        event('workflow.state.changed', { from: 'CREATED', to: 'QUEUED' })
      ], { persistencePrincipal: owner });
    };

    const winnerInserted = deferred();
    const loserStarted = deferred();
    let winnerPid;
    let loserPid;
    let initializerPid;
    let transactionCount = 0;
    const transactionWithPrincipal = writer.persistence.db.transactionWithPrincipal.bind(writer.persistence.db);
    writer.persistence.db.transactionWithPrincipal = (principal, work) => {
      const transactionIndex = ++transactionCount;
      return transactionWithPrincipal(principal, async (client, identity) => {
        const pid = client.processID;
        if (transactionIndex === 1) winnerPid = pid;
        if (transactionIndex === 2) {
          loserPid = pid;
          loserStarted.resolve();
        }
        const originalQuery = client.query;
        client.query = async (sql, values) => {
          if (
            transactionIndex === 1 &&
            typeof sql === 'string' &&
            sql.trimStart().startsWith('INSERT INTO workflows(')
          ) {
            const result = await originalQuery.call(client, sql, values);
            winnerInserted.resolve();
            await releaseWinnerGate.promise;
            return result;
          }
          return originalQuery.call(client, sql, values);
        };
        try {
          return await work(client, identity);
        } finally {
          client.query = originalQuery;
        }
      });
    };

    winnerResult = settle(create(owners[0]));
    await withPostgresDeadline('winning workflow insert', () => winnerInserted.promise);
    assert.ok(winnerPid, 'the winning workflow insert must use a PostgreSQL backend');

    loserResult = settle(create(owners[1]));
    await withPostgresDeadline('losing workflow transaction', () => loserStarted.promise);
    await waitForBlockedBackend({
      admin,
      databaseName,
      getPid: () => loserPid,
      queryPrefix: 'INSERT INTO workflows(',
      label: 'the second workflow creator to block on the same workflow ID'
    });

    initializer.pool.once('acquire', client => { initializerPid = client.processID; });
    initializerResult = settle(initializer.persistence.initialize());

    const stopWaitingForInitializer = new AbortController();
    const initializerBlocked = waitForBlockedBackend({
      admin,
      databaseName,
      getPid: () => initializerPid,
      queryPrefix: 'CREATE TABLE IF NOT EXISTS schema_migrations',
      label: 'the second fixture schema initializer to block behind the workflow relation lock',
      signal: stopWaitingForInitializer.signal
    }).then(() => ({ state: 'blocked' }));

    const firstInitializerState = await Promise.race([
      initializerResult,
      initializerBlocked
    ]);
    if (firstInitializerState.state !== 'blocked') {
      stopWaitingForInitializer.abort(new Error('schema initializer completed without blocking'));
    }

    releaseWinnerGate.resolve();
    const [winner, loser, initializerOutcome] = await Promise.all([
      winnerResult,
      loserResult,
      initializerResult
    ]);

    assert.equal(winner.status, 'fulfilled', describeOutcome(winner));
    assert.equal(loser.status, 'rejected', describeOutcome(loser));
    assert.equal(loser.reason?.code, 'WORKFLOW_ID_CONFLICT', describeOutcome(loser));
    assert.equal(initializerOutcome.status, 'fulfilled', describeOutcome(initializerOutcome));

    const stored = await writer.persistence.workflows.findById(workflowId, tenantId, {
      persistencePrincipal: owners[0]
    });
    assert.equal(stored?.userId, owners[0].ownerId);
    assert.equal(await writer.persistence.workflows.findById(workflowId, tenantId, {
      persistencePrincipal: owners[1]
    }), null);
    const history = await writer.persistence.events.findByAggregateId(workflowId, { tenantId });
    assert.deepEqual(history.map(event => event.type), ['workflow.created', 'workflow.state.changed']);
  } finally {
    releaseWinnerGate.resolve();
    await runPostgresCleanup([
      ['settle workflow operations', () => Promise.all([winnerResult, loserResult, initializerResult])],
      ...contexts.reverse().map(context => ['close ' + context.schema, () => context.close()]),
      ['drop isolated test database', () => admin.query('DROP DATABASE IF EXISTS "' + databaseName + '" WITH (FORCE)')],
      ['close database administration pool', () => adminContext.close()]
    ]);
  }
});

test('PostgreSQL test context drops its schema even if ending the schema pool fails', async () => {
  const context = await createPostgresTestContext({ prefix: 'orient_cleanup_end' });
  const admin = createPostgresTestPool({ connectionString: process.env.DATABASE_URL });
  const end = context.pool.end.bind(context.pool);
  context.pool.end = async () => {
    await end();
    throw new Error('injected pool.end failure');
  };
  try {
    await assert.rejects(context.close(), /injected pool\.end failure/);
    const result = await admin.pool.query('SELECT to_regnamespace($1) AS schema', [context.schema]);
    assert.equal(result.rows[0].schema, null);
  } finally {
    await admin.close();
  }
});

test('PostgreSQL test context releases and reports clients left checked out', async () => {
  const context = await createPostgresTestContext({ prefix: 'orient_cleanup_client' });
  await context.pool.connect();
  await assert.rejects(context.close(), /1 client\(s\) still checked out at shutdown/);
  assert.equal(context.pool.totalCount, 0);
});
