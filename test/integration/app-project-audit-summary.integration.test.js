'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');

async function exercise() {
  const assert = require('node:assert/strict');
  const { once } = require('node:events');
  const { randomUUID } = require('node:crypto');
  const { createPersistencePrincipal } = require('./src/core/security/persistence-principal');
  const ExecutionContext = require('./src/core/execution/execution-context');
  const { server, runtime } = require('./app.js');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const cookie = response => {
    const value = response.headers.get('set-cookie');
    assert.ok(value, 'expected a session cookie');
    return value.split(';', 1)[0];
  };
  const post = (pathname, body, headers = {}) => fetch(origin + pathname, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const get = async (pathname, session) => {
    const response = await fetch(origin + pathname, { headers: { Cookie: session } });
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : await response.text();
    return { status: response.status, body };
  };
  const login = await post('/api/owner/login', {
    username: 'Admin', password: process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD
  });
  assert.equal(login.status, 200);
  const { csrfToken } = await login.json();
  const rotation = await post('/api/owner/password', {
    password: 'owner-audit-rotated-9X!', confirmPassword: 'owner-audit-rotated-9X!'
  }, { Cookie: cookie(login), 'X-ORIENT-CSRF': csrfToken });
  assert.equal(rotation.status, 200);
  const ownerCookie = cookie(rotation);
  const rotated = await rotation.json();
  const register = async username => {
    const response = await post('/api/auth/register', { username, password: 'audit-user-password-9X!' });
    assert.equal(response.status, 201);
    await response.arrayBuffer();
    const signedIn = await post('/api/auth/login', { identifier: username, password: 'audit-user-password-9X!' });
    assert.equal(signedIn.status, 200);
    await signedIn.arrayBuffer();
    return cookie(signedIn);
  };
  const caller = await register('AuditFixtureCaller');
  const foreign = await register('AuditFixtureForeign');
  const accounts = await get('/api/owner/users', ownerCookie);
  assert.equal(accounts.status, 200);
  const idFor = username => accounts.body.users.find(user => user.username === username)?.id;
  const callerId = idFor('AuditFixtureCaller');
  assert.ok(callerId && idFor('AuditFixtureForeign') && callerId !== idFor('AuditFixtureForeign'));

  // Use the actual audit tool and the real task API, on a disposable checkout.
  const result = await post('/api/v1/tasks', { goal: 'افحص المشروع', idempotencyKey: 'audit-summary-fixture-0001' }, {
    Cookie: ownerCookie, 'X-ORIENT-CSRF': rotated.csrfToken, 'Idempotency-Key': 'audit-summary-fixture-0001'
  });
  assert.equal(result.status, 201);
  const created = (await result.json()).task;
  assert.equal(created.status, 'completed');
  const tenantId = runtime.tenantId;
  const principal = (userId, role) => createPersistencePrincipal({ tenantId, userId, role, sessionId: 'fixture-storage-session' });
  const real = await runtime.persistence.executions.findById(created.id, {
    tenantId, persistencePrincipal: principal(runtime.userId, 'owner')
  });
  assert.equal(real.steps.length, 1);
  assert.equal(real.steps[0].tool, 'project.audit');
  assert.equal(real.steps[0].status, 'completed');
  const output = real.steps[0].result;
  assert.equal(output.audit.modificationAllowed, false);
  assert.equal(output.audit.commandExecutionAllowed, false);

  // Build synthetic caller-owned execution contexts through the real
  // context state transitions and Runtime persistence coordinator; do not
  // bypass storage validation or grant task creation to ordinary users.
  async function seed({ tool = 'project.audit', planTool = tool, stepCount = 1, finished = true, mutate = value => value, mutateFinal = null } = {}) {
    const context = new ExecutionContext({
      requestId: randomUUID(), input: 'audit fixture', tenantId, userId: callerId
    });
    const plan = { ...structuredClone(real.plan), intent: planTool, tool: planTool,
      steps: Array.from({ length: stepCount }, (_, index) => ({ ...structuredClone(real.plan.steps[0]), step: index + 1, tool: planTool })) };
    context.start();
    context.transitionAgentTo('planning');
    context.setPlan(plan);
    context.transitionAgentTo('validating');
    context.transitionAgentTo('executing');
    context.setTool(tool);
    const value = mutate(structuredClone(output));
    for (let step = 1; step <= stepCount; step++) {
      context.startStep({ step, tool });
      context.completeStep({ step, tool, result: value });
    }
    if (mutateFinal) context.setResult(mutateFinal(structuredClone(value)));
    context.transitionAgentTo('observing');
    context.transitionAgentTo('evaluating');
    if (finished) context.complete();
    await runtime.persistenceCoordinator.checkpoint(context, 'insert', 'test_fixture', principal(callerId, 'user'));
    return context.executionId;
  }

  const ownId = await seed();
  // Both results must be valid independently, yet disagreement must never
  // publish a summary. Toggle exactly the known test-path observation.
  const flipTestObservation = value => {
    const detected = value.strengths.some(item => item.id === 'test-directory');
    return {
      ...value,
      strengths: [...value.strengths.filter(item => item.id !== 'test-directory'),
        ...(detected ? [] : [{ id: 'test-directory' }])],
      gaps: [...value.gaps.filter(item => item.id !== 'missing-test-directory'),
        ...(detected ? [{ id: 'missing-test-directory' }] : [])]
    };
  };
  const alternateId = await seed({ mutate: flipTestObservation });
  const disagreeingId = await seed({ mutateFinal: flipTestObservation });
  const negatives = [
    [await seed({ tool: 'project.propose_changes' }), false],
    [await seed({ planTool: 'project.propose_changes' }), false],
    [await seed({ stepCount: 0 }), false],
    [await seed({ stepCount: 2 }), false],
    [await seed({ finished: false }), false],
    [await seed({ mutate: value => ({ ...value, gaps: null }) }), true],
    [await seed({ mutate: value => ({ ...value, strengths: [...value.strengths, { id: 'test-directory' }],
      gaps: [...value.gaps, { id: 'missing-test-directory' }] }) }), true],
    [await seed({ mutate: value => ({ ...value, audit: { ...value.audit, commandExecutionAllowed: true } }) }), true],
    [await seed({ mutateFinal: value => ({ ...value, audit: { ...value.audit, modificationAllowed: true } }) }), true]
  ];
  const detail = (id, session) => get('/api/v1/tasks/' + id, session);
  const negativeTasks = [];
  for (const [id, isAudit] of negatives) {
    const response = await detail(id, caller);
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body.task, 'projectAuditSummary'), false);
    negativeTasks.push([response.body.task, isAudit]);
  }
  const disagreeing = await detail(disagreeingId, caller);
  assert.equal(disagreeing.status, 200);
  assert.equal(disagreeing.body.task.projectAudit, true);
  assert.equal(Object.hasOwn(disagreeing.body.task, 'projectAuditSummary'), false,
    'two independently valid but disagreeing results must not publish a summary');
  const denied = await detail(ownId, foreign);
  const absent = await detail(randomUUID(), foreign);
  assert.equal(denied.status, 404);
  assert.deepEqual(denied, absent);
  assert.doesNotMatch(JSON.stringify(denied), /projectAudit/);
  assert.equal((await detail(created.id, caller)).status, 404);

  const deniedWrite = await post('/api/v1/tasks', { goal: 'افحص المشروع', idempotencyKey: 'caller-no-write-fixture' }, {
    Cookie: caller
  });
  assert.equal(deniedWrite.status, 401);
  await deniedWrite.arrayBuffer();
  const deniedWorkbench = await fetch(origin + '/workbench', { headers: { Cookie: caller }, redirect: 'manual' });
  assert.equal(deniedWorkbench.status, 302);
  await deniedWorkbench.arrayBuffer();

  const ownerDetail = await detail(created.id, ownerCookie);
  const callerDetail = await detail(ownId, caller);
  assert.equal(ownerDetail.status, 200);
  assert.equal(callerDetail.status, 200);
  const expected = {
    sourcePath: 'detected', testPath: process.env.ORIENT_TEST_AUDIT_HAS_TEST === '1' ? 'detected' : 'not_detected',
    instructions: 'detected', git: 'not_detected', manifest: 'detected'
  };
  assert.deepEqual([ownerDetail.body.task.projectAuditSummary, callerDetail.body.task.projectAuditSummary], [expected, expected]);
  assert.equal(ownerDetail.body.task.projectAudit, true);
  assert.equal(callerDetail.body.task.projectAudit, true);
  const alternate = await detail(alternateId, caller);
  assert.equal(alternate.status, 200);
  assert.equal(alternate.body.task.projectAudit, true);
  assert.deepEqual(alternate.body.task.projectAuditSummary, {
    ...expected, testPath: expected.testPath === 'detected' ? 'not_detected' : 'detected'
  });
  for (const [task, isAudit] of negativeTasks) {
    if (isAudit) assert.equal(task.projectAudit, true);
    else assert.equal(Object.hasOwn(task, 'projectAudit'), false);
  }
  assert.deepEqual((await detail(ownId, caller)).body.task.projectAuditSummary, expected);
  const visible = JSON.stringify([ownerDetail, callerDetail]);
  assert.doesNotMatch(visible, /projectRoot|agentInstructions|private-audit-instructions-fixture|safe-to-proceed|recommendation|score/);
  assert.ok(!visible.includes(process.cwd()), 'absolute project path must not be exposed');
  const list = await get('/api/v1/tasks', caller);
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some(item => item.id === ownId));
  assert.ok(list.body.items.every(item => !Object.hasOwn(item, 'projectAuditSummary') && !Object.hasOwn(item, 'projectAudit')));
  process.kill(process.pid, 'SIGTERM');
}

for (const mode of ['json', 'sqlite']) {
  for (const hasTest of [true, false]) {
    test('production task detail exposes only scoped project audit observations (' + mode + ', test path ' + hasTest + ')', { timeout: 90000 }, async () => {
      const source = path.resolve(__dirname, '../..');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-audit-summary-'));
      const project = path.join(root, 'project');
      try {
        fs.cpSync(source, project, { recursive: true, filter(file) {
          const relative = path.relative(source, file);
          if (!relative) return true;
          const top = relative.split(path.sep)[0];
          return !['.git', 'node_modules', 'data', '.orient-data', 'coverage'].includes(top)
            && !top.startsWith('.env') && (hasTest || top !== 'test');
        } });
        fs.writeFileSync(path.join(project, 'AGENT.md'), 'private-audit-instructions-fixture');
        if (fs.existsSync(path.join(source, 'node_modules'))) {
          fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'junction');
        }
        const listener = net.createServer();
        listener.listen(0, '127.0.0.1');
        await once(listener, 'listening');
        const port = listener.address().port;
        await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        execFileSync(process.execPath, ['-e', '(' + exercise.toString() + ')().catch(error => { console.error(error); process.exit(1); });'], {
          cwd: project, timeout: 80000, maxBuffer: 2 * 1024 * 1024,
          env: {
            ...process.env, NODE_ENV: 'test', ORIENT_TEST_COMPOSITION: '1',
            ORIENT_TEST_AUDIT_HAS_TEST: hasTest ? '1' : '0',
            ORIENT_OWNER_BOOTSTRAP_PASSWORD: 'owner-audit-bootstrap-8Z!',
            ORIENT_OWNER_EMAIL: 'audit-summary-fixture@orient.invalid',
            ORIENT_DATA_DIR: path.join(project, '.orient-data'),
            ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'),
            ORIENT_PERSISTENCE: mode, ORIENT_PERSISTENCE_PROFILE: 'local',
            ORIENT_PERSISTENCE_CAPABILITIES: '', ORIENT_TENANT_ID: 'local',
            ORIENT_DATABASE_URL: '', DATABASE_URL: '', ORIENT_MODEL_PROVIDER: 'none',
            ORIENT_ALLOW_UNSANDBOXED: '', ORIENT_BROWSER_RUNTIME_ORIGIN: '',
            HOST: '127.0.0.1', PORT: String(port)
          }
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
