'use strict';
// Synthetic, loopback-only benchmark. No account, data, provider or remote
// endpoint comes from the operator. The child always uses its own repository.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

async function measure() {
  const { server } = require(path.resolve('app.js'));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = '/api/v1/user/chat';
  async function request(url, headers = {}, body = null) {
    const response = await fetch(origin + url, {
      redirect: 'error',
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000)
    });
    return { data: await response.json(), status: response.status, headers: response.headers };
  }
  async function account(name) {
    const registration = await request(
      '/api/auth/register',
      {},
      { username: name, password: randomBytes(30).toString('hex') }
    );
    assert.equal(registration.status, 201);
    const auth = { Cookie: registration.headers.get('set-cookie').split(';')[0] };
    const { data: s } = await request(base + '/session', auth);
    const proof = { ...auth, 'X-Orient-User-Chat-Session': s.sessionTag, 'X-Orient-CSRF': s.csrfToken };
    const { data: init } = await request(base + '/initialize', proof, {});
    proof['X-Orient-User-Chat-Init'] = init.initTag;
    const space = (body) => request(base + '/personal', proof, body);
    const file = await space({ kind: 'save', title: name, input: 'تجربة'.repeat(60) });
    assert.equal(file.status, 200);
    const { data: task } = await request('/user/chat/session', auth);
    return {
      space,
      name,
      id: file.data.item.id,
      tasks: () =>
        request('/user/chat/tasks?limit=20', { ...auth, 'X-Orient-User-Chat-Session': task.sessionTag })
    };
  }
  const users = await Promise.all([account('North'), account('South')]);
  async function scenario(label, n, parallel, work) {
    const t0 = performance.now(),
      cpu = process.cpuUsage(),
      times = [];
    let errors = 0,
      limited = 0,
      peak = process.memoryUsage().rss;
    async function sample(i) {
      const start = performance.now();
      try {
        if ((await work(users[i % 2], i)) === 429) limited++;
      } catch {
        errors++;
      }
      times.push(performance.now() - start);
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    for (let i = 0; i < n; i += parallel)
      await Promise.all(Array.from({ length: Math.min(parallel, n - i) }, (_, j) => sample(i + j)));
    const duration = performance.now() - t0,
      delta = process.cpuUsage(cpu);
    times.sort((a, b) => a - b);
    const pct = (p) => Number(times[Math.ceil(n * p) - 1].toFixed(2));
    return {
      label,
      requests: n,
      concurrency: parallel,
      p50ms: pct(0.5),
      p95ms: pct(0.95),
      p99ms: pct(0.99),
      throughputPerSec: Number(((1000 * n) / duration).toFixed(1)),
      errors,
      rateLimited: limited,
      cpuMs: Math.round((delta.user + delta.system) / 1000),
      peakRSSMiB: Math.round(peak / 1048576)
    };
  }
  async function list(u) {
    const r = await u.space({ kind: 'files' });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.items.map((x) => [x.id, x.title]),
      [[u.id, u.name]]
    );
  }
  for (const u of users) await list(u);
  const results = [
    await scenario('workspace_list', 120, 4, list),
    await scenario('draft', 80, 4, async (u) => {
      const r = await u.space({ kind: 'plan', lang: 'ar', input: 'العمل، القراءة، الرياضة' });
      assert.equal(r.data.text, '☐ العمل\n☐ القراءة\n☐ الرياضة');
    }),
    await scenario('foreign_file_read_denied', 36, 6, async (u, i) => {
      const r = await u.space({ kind: 'file', id: users[1 - (i % 2)].id });
      assert.equal(r.status, 404);
      assert.ok(!('item' in r.data));
    }),
    await scenario('task_spike', 50, 10, async (u) => {
      const r = await u.tasks();
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) > 0);
        return 429;
      }
      assert.equal(r.status, 200);
      assert.deepEqual(r.data.items, []);
    })
  ];
  for (const u of users) await list(u);
  assert.ok(results.every((r) => r.errors === 0));
  assert.ok(results.at(-1).rateLimited >= 26);
  const report = {
    node: process.version,
    os: process.platform,
    arch: process.arch,
    cpus: os.availableParallelism(),
    engine: process.env.ORIENT_PERSISTENCE,
    users: 2,
    tenantCount: 1,
    dbPool: null,
    sample: 'client and server in one process, warm local reads, two isolated accounts',
    results
  };
  fs.writeFileSync('benchmark.json', JSON.stringify(report));
  process.kill(process.pid, 'SIGTERM');
}

async function run() {
  const source = path.resolve(__dirname, '..');
  const reports = [];
  for (const engine of ['json', 'sqlite']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-load-'));
    const project = path.join(root, 'orient-load-app');
    fs.mkdirSync(project, { mode: 0o700 });
    try {
      for (const name of ['app.js', 'server.js', 'src', 'website', 'package.json'])
        fs.cpSync(path.join(source, name), path.join(project, name), { recursive: true });
      fs.copyFileSync(__filename, path.join(project, 'probe.cjs'));
      fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'dir');
      const probe = require('node:net').createServer();
      probe.listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const port = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      const child = spawnSync(process.execPath, ['probe.cjs', '--isolated'], {
        cwd: project,
        encoding: 'utf8',
        timeout: 60000,
        env: {
          NODE_ENV: 'test',
          ORIENT_TEST_COMPOSITION: '1',
          PATH: process.env.PATH,
          HOME: root,
          ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'),
          HOST: '127.0.0.1',
          PORT: String(port),
          ORIENT_DATA_DIR: path.join(project, '.orient-data'),
          ORIENT_OWNER_BOOTSTRAP_PASSWORD: randomBytes(28).toString('hex'),
          ORIENT_PERSONAL_UI_ENABLED: '1',
          ORIENT_ANSWER_ONLY_ENABLED: '1',
          ORIENT_MODEL_PROVIDER: 'none',
          ORIENT_PERSISTENCE: engine,
          ORIENT_PERSISTENCE_PROFILE: 'local'
        }
      });
      if (child.status !== 0) throw new Error(engine + ' benchmark failed: ' + child.stderr?.slice(-500));
      reports.push(JSON.parse(fs.readFileSync(path.join(project, 'benchmark.json'), 'utf8')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(reports, null, 2));
}
const isolated =
  process.argv[2] === '--isolated' &&
  path.basename(__filename) === 'probe.cjs' &&
  path.dirname(__filename) === process.cwd() &&
  path.basename(process.cwd()).startsWith('orient-load-');
(isolated ? measure() : run()).catch((e) => {
  console.error(e);
  process.exit(1);
});
