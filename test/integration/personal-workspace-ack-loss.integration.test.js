'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const {
  acquireMaintenanceLock,
  recoverMaintenanceLock,
  RECOVERY_CONFIRMATION
} = require('../../src/infrastructure/backup/maintenance-lock');

// Runs inside a disposable copy of the application. No test endpoint or
// fault flag is added to the production server.
async function exercise() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const { server } = require('./app.js');
  await require('node:events').once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const chat = '/api/v1/user/chat';
  const restarted = process.env.TEST_PHASE === 'restart';

  async function request(url, headers, body) {
    const response = await fetch(origin + url, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, ...headers, ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  async function account(username) {
    const login = await request(
      '/api/auth/' + (restarted ? 'login' : 'register'),
      {},
      {
        username,
        password: process.env.TEST_ACCOUNT_PASSWORD
      }
    );
    assert.equal(login.status, restarted ? 200 : 201);
    const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
    const session = await request(chat + '/session', headers);
    assert.equal(session.status, 200);
    headers['X-Orient-User-Chat-Session'] = session.data.sessionTag;
    headers['X-Orient-CSRF'] = session.data.csrfToken;
    const init = await request(chat + '/initialize', headers, {});
    assert.equal(init.status, 200);
    headers['X-Orient-User-Chat-Init'] = init.data.initTag;
    return (body) => request(chat + '/personal', headers, body);
  }

  const [a, b] = await Promise.all([account('North'), account('South')]);
  const seed = (title) => ({ kind: 'save', title, input: 'initial-' + title });
  const update = (id, revision) => ({
    ...seed('North'),
    id,
    revision: String(revision),
    input: 'edit-' + revision
  });

  async function verifyRetries({ first, second }, revision) {
    const edit = update(first, revision);
    const foreign = { kind: 'file', id: first };
    const replies = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 3 ? a(edit) : b(foreign))));
    for (const [i, reply] of replies.entries()) {
      if (i % 3) {
        assert.equal(reply.status, 409);
        assert.equal(reply.data.code, 'WORKSPACE_CHANGED');
      } else {
        assert.equal(reply.status, 404);
        assert.ok(!('item' in reply.data));
      }
    }
    for (const [client, id, expected, value] of [
      [a, first, revision + 1, edit.input],
      [b, second, 1, 'initial-South']
    ]) {
      const list = await client({ kind: 'files' });
      assert.equal(list.status, 200);
      assert.deepEqual(
        list.data.items.map((x) => x.id),
        [id]
      );
      const read = await client({ kind: 'file', id });
      assert.equal(read.status, 200);
      assert.equal(read.data.item.revision, expected);
      assert.equal(read.data.item.input, value);
    }
  }

  // Only arm the next request after all other responses have been consumed.
  // Trigger the fault at the HTTP boundary after the real store has committed.
  function interruptReply(id, revision, crash) {
    server.prependOnceListener('request', (req, res) => {
      assert.equal(req.url, chat + '/personal');
      const end = res.end;
      res.end = function (body, ...rest) {
        const result = JSON.parse(body);
        if (
          res.statusCode !== 200 ||
          result.code !== 'WORKSPACE_SAVED' ||
          result.item.id !== id ||
          result.item.revision !== revision
        ) {
          return end.call(this, body, ...rest);
        }
        if (crash) process.kill(process.pid, 'SIGKILL');
        else res.destroy();
        return this;
      };
    });
  }

  if (restarted) {
    await verifyRetries(JSON.parse(fs.readFileSync('ids.json', 'utf8')), 2);
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  const first = await a(seed('North')),
    second = await b(seed('South'));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const ids = { first: first.data.item.id, second: second.data.item.id };
  fs.writeFileSync('ids.json', JSON.stringify(ids));
  interruptReply(ids.first, 2, false);
  await assert.rejects(a(update(ids.first, 1)), (error) =>
    ['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code)
  );
  await verifyRetries(ids, 1);
  interruptReply(ids.first, 3, true);
  await a(update(ids.first, 2));
  assert.fail('expected the application to stop before acknowledging the second edit');
}

for (const engine of ['json', 'sqlite']) {
  test(
    engine + ' conditional edits survive a lost reply and a pre-acknowledgement crash',
    {
      skip: process.platform !== 'linux',
      timeout: 75000
    },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-lost-reply-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const source = path.resolve(__dirname, '../..');
      const repoRoot = path.join(root, 'project');
      fs.mkdirSync(repoRoot, { mode: 0o700 });
      for (const name of ['app.js', 'server.js', 'package.json', 'src', 'website'])
        fs.cpSync(path.join(source, name), path.join(repoRoot, name), { recursive: true });
      fs.symlinkSync(path.join(source, 'node_modules'), path.join(repoRoot, 'node_modules'), 'dir');
      const environment = {
        PATH: process.env.PATH,
        HOME: root,
        HOST: '127.0.0.1',
        ORIENT_TENANT_ID: 'local',
        NODE_ENV: 'test',
        ORIENT_TEST_COMPOSITION: '1',
        ORIENT_DATA_DIR: path.join(repoRoot, '.orient-data'),
        ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'),
        ORIENT_PERSONAL_UI_ENABLED: '1',
        ORIENT_ANSWER_ONLY_ENABLED: '1',
        ORIENT_MODEL_PROVIDER: 'none',
        ORIENT_PERSISTENCE: engine,
        ORIENT_PERSISTENCE_PROFILE: 'local',
        ORIENT_OWNER_BOOTSTRAP_PASSWORD: randomBytes(28).toString('hex'),
        TEST_ACCOUNT_PASSWORD: randomBytes(28).toString('hex')
      };
      async function run(phase) {
        const probe = require('node:net').createServer();
        probe.listen(0, '127.0.0.1');
        await once(probe, 'listening');
        const port = probe.address().port;
        await new Promise((resolve) => probe.close(resolve));
        const result = spawnSync(
          process.execPath,
          ['-e', '(' + exercise.toString() + ')().catch(e => { console.error(e); process.exit(1); })'],
          {
            cwd: repoRoot,
            env: { ...environment, PORT: String(port), TEST_PHASE: phase },
            timeout: 30000,
            killSignal: 'SIGKILL',
            encoding: 'utf8'
          }
        );
        assert.ifError(result.error);
        assert.deepEqual(
          [result.status, result.signal],
          phase === 'restart' ? [0, null] : [null, 'SIGKILL'],
          result.stderr
        );
      }

      await run('initial');
      assert.throws(() => acquireMaintenanceLock({ repoRoot }), { code: 'BACKUP_MAINTENANCE_LOCK_STALE' });
      const recovery = recoverMaintenanceLock({
        repoRoot,
        confirmation: RECOVERY_CONFIRMATION,
        reason: 'Synthetic pre-acknowledgement crash'
      });
      assert.equal(recovery.recovered, true);
      await run('restart');
      acquireMaintenanceLock({ repoRoot }).release();
    }
  );
}
