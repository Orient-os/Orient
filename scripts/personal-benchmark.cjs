'use strict';
// Synthetic, loopback-only benchmark. No account, data, provider or remote
// endpoint comes from the operator. The child always uses its own repository.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

async function measure() {
  const extended = process.env.BENCHMARK_PROFILE === 'extended';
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
  async function scenario(label, n, parallel, work, pauseMs = 0) {
    const t0 = performance.now(),
      cpu = process.cpuUsage(),
      times = [];
    let errors = 0,
      limited = 0,
      conflicts = 0,
      full = 0,
      peak = process.memoryUsage().rss;
    async function sample(i) {
      const start = performance.now();
      try {
        const outcome = await work(users[i % 2], i);
        if (outcome === 429) limited++;
        if (outcome === 'WORKSPACE_CHANGED') conflicts++;
        if (outcome === 'WORKSPACE_FULL') full++;
      } catch {
        errors++;
      }
      times.push(performance.now() - start);
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    for (let i = 0; i < n; i += parallel) {
      if (i && pauseMs) await wait(pauseMs);
      await Promise.all(Array.from({ length: Math.min(parallel, n - i) }, (_, j) => sample(i + j)));
    }
    const duration = performance.now() - t0,
      delta = process.cpuUsage(cpu);
    times.sort((a, b) => a - b);
    const pct = (p) => Number(times[Math.ceil(n * p) - 1].toFixed(2));
    return {
      label,
      requests: n,
      concurrency: parallel,
      pauseMs,
      durationMs: Number(duration.toFixed(2)),
      p50ms: pct(0.5),
      p95ms: pct(0.95),
      p99ms: pct(0.99),
      throughputPerSec: Number(((1000 * n) / duration).toFixed(1)),
      errors,
      conflicts,
      full,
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
  const startedAt = new Date().toISOString();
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
  assert.ok(results.at(-1).rateLimited >= 26);
  assert.ok(results.at(-1).rateLimited < 50);
  const winners = new Map();
  results.push(
    await scenario('revision_contention', 16, 16, async (u, i) => {
      const input = 'revision-' + i;
      const r = await u.space({ kind: 'save', id: u.id, revision: '1', title: u.name, input });
      if (r.status === 409) {
        assert.equal(r.data.code, 'WORKSPACE_CHANGED');
        return r.data.code;
      }
      assert.equal(r.status, 200);
      assert.equal(r.data.item.revision, 2);
      assert.ok(!winners.has(u));
      winners.set(u, input);
    })
  );
  assert.equal(results.at(-1).conflicts, 14);
  for (const u of users) await list(u);
  if (extended) {
    results.push(await scenario('workspace_stress', 160, 16, list));
    // Pacing is outside the latency measurement and inside wall throughput.
    // The 23 pauses span one entire task admission window without polling.
    results.push(await scenario('paced_list', 48, 2, list, 500));
    results.push(
      await scenario('task_recovery', 2, 2, async (u) => {
        const r = await u.tasks();
        assert.equal(r.status, 200);
        assert.deepEqual(r.data.items, []);
      })
    );
    results.push(
      await scenario('workspace_capacity', 164, 8, async (u, i) => {
        const r = await u.space({ kind: 'save', title: u.name + '-' + i, input: 'sample' });
        if (r.status === 409) {
          assert.equal(r.data.code, 'WORKSPACE_FULL');
          return r.data.code;
        }
        assert.equal(r.status, 200);
      })
    );
    assert.equal(results.at(-1).full, 6);
    for (const u of users) {
      const inventory = async () => {
        const { status, data } = await u.space({ kind: 'files' });
        assert.equal(status, 200);
        assert.equal(data.items.length, 80);
        assert.equal(new Set(data.items.map((item) => item.id)).size, 80);
        assert.ok(data.items.every((item) => item.title === u.name || item.title.startsWith(u.name + '-')));
        return data.items;
      };
      const victim = (await inventory()).find((item) => item.id !== u.id);
      const removal = await u.space({ kind: 'remove', id: victim.id, revision: '1' });
      assert.equal(removal.status, 200);
      const replacement = await u.space({ kind: 'save', title: u.name + '-after', input: 'restored' });
      assert.equal(replacement.status, 200);
      const current = await inventory();
      assert.ok(current.every((item) => item.id !== victim.id));
      assert.ok(current.some((item) => item.id === replacement.data.item.id));
    }
  }
  for (const u of users) {
    const r = await u.space({ kind: 'file', id: u.id });
    assert.equal(r.status, 200);
    assert.equal(r.data.item.revision, 2);
    assert.equal(r.data.item.input, winners.get(u));
  }
  assert.ok(results.every((r) => r.errors === 0));
  const report = {
    schemaVersion: 2,
    profile: process.env.BENCHMARK_PROFILE,
    startedAt,
    finishedAt: new Date().toISOString(),
    appVersion: require(path.resolve('package.json')).version,
    sqlite: process.versions.sqlite ?? null,
    node: process.version,
    os: process.platform,
    arch: process.arch,
    cpus: os.availableParallelism(),
    engine: process.env.ORIENT_PERSISTENCE,
    users: 2,
    tenantCount: 1,
    dbPool: null,
    sample: 'one local client/server process per tenant, two synthetic accounts, RSS sampled per completion',
    results
  };
  fs.writeFileSync('benchmark.json', JSON.stringify(report));
  process.kill(process.pid, 'SIGTERM');
}

async function probeTenant(engine, profile, index) {
  const source = path.resolve(__dirname, '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-load-'));
  const project = path.join(root, 'orient-load-app');
  try {
    fs.mkdirSync(project, { mode: 0o700 });
    for (const name of ['app.js', 'server.js', 'src', 'website', 'package.json'])
      fs.cpSync(path.join(source, name), path.join(project, name), { recursive: true });
    fs.copyFileSync(__filename, path.join(project, 'probe.cjs'));
    fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'dir');
    const probe = require('node:net').createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    await execFile(process.execPath, ['probe.cjs', '--isolated'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 60000,
      killSignal: 'SIGKILL',
      env: {
        BENCHMARK_PROFILE: profile,
        ORIENT_TENANT_ID: 'bench-' + index,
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
    const report = JSON.parse(fs.readFileSync(path.join(project, 'benchmark.json'), 'utf8'));
    return { ...report, tenantIndex: index, cleanShutdown: true };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function readBaseline() {
  const chunks = [];
  let size = 0;
  try {
    if (process.stdin.isTTY) throw new Error();
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) throw new Error();
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(input)) throw new Error();
    return input;
  } catch {
    throw new Error('Invalid benchmark baseline on standard input');
  }
}

async function run() {
  const args = process.argv.slice(2);
  if (new Set(args).size !== args.length || args.some((arg) => !['--extended', '--compare'].includes(arg))) {
    throw new Error('Usage: node scripts/personal-benchmark.cjs [--extended] [--compare < prior.json]');
  }
  const baseline = args.includes('--compare') ? await readBaseline() : null;
  const profile = args.includes('--extended') ? 'extended' : 'quick';
  const concurrentRuntimes = profile === 'extended' ? 2 : 1;
  const reports = [];
  for (const engine of ['json', 'sqlite']) {
    const batch = await Promise.allSettled(
      Array.from({ length: concurrentRuntimes }, (_, i) => probeTenant(engine, profile, i + 1))
    );
    if (batch.some((x) => x.status === 'rejected')) throw new Error(engine + ' benchmark failed');
    const starts = batch.map((x) => Date.parse(x.value.startedAt));
    const ends = batch.map((x) => Date.parse(x.value.finishedAt));
    assert.ok(Math.max(...starts) < Math.min(...ends), 'measurement periods must overlap');
    for (const row of batch) reports.push({ ...row.value, concurrentRuntimes });
  }
  if (baseline) {
    const changes = require('./lib/compare-personal-benchmark')(baseline, reports);
    reports.forEach((row, i) => {
      row.deltaFromBaseline = changes[i];
    });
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
