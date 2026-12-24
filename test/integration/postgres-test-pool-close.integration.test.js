'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createPostgresTestPool, withPostgresDeadline } = require('../helpers/postgres-test-context');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const leaked of [false, true]) {
  test(`fixture cleanup awaits physical PostgreSQL disconnect (${leaked ? 'checked out' : 'idle'} client)`, async () => {
    const fixture = createPostgresTestPool({ connectionString: process.env.DATABASE_URL });
    const observer = new Pool({ connectionString: process.env.DATABASE_URL });
    const client = await fixture.pool.connect();
    const entered = deferred();
    const release = deferred();
    const endObserved = deferred();
    client.once('end', endObserved.resolve);
    const connection = client.connection;
    const originalEnd = connection.end;
    // Delay the real driver's graceful Terminate packet until the test releases
    // it. No time-based sleeps: this simulates the physical-close race exactly.
    connection.end = function () {
      connection.end = originalEnd;
      entered.resolve();
      return release.promise.then(() => originalEnd.call(connection));
    };
    if (!leaked) client.release();
    let closeSettled = false;
    const closed = fixture.close().then(
      () => { closeSettled = true; return { status: 'fulfilled' }; },
      error => { closeSettled = true; return { status: 'rejected', error }; }
    );
    try {
      await withPostgresDeadline('graceful close reached driver', () => entered.promise);
      const result = await observer.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid=$1) AS live', [client.processID]);
      assert.equal(result.rows[0].live, true, 'test must hold a real backend open');
      await nextTurn();
      assert.equal(closeSettled, false, 'pool cleanup must not settle while the physical socket is still live');
    } finally {
      release.resolve();
      try {
        await withPostgresDeadline('physical client end', () => endObserved.promise);
        const outcome = await closed;
        if (leaked) {
          assert.equal(outcome.status, 'rejected');
          assert.match(outcome.error.message, /1 client\(s\) still checked out at shutdown/);
        } else assert.equal(outcome.status, 'fulfilled');
        assert.equal(fixture.pool.totalCount, 0);
      } finally { await observer.end(); }
    }
  });
}
