'use strict';
const test=require('node:test'); const assert=require('node:assert/strict'); const fs=require('node:fs'); const path=require('node:path');
const createServer=require('../../../../src/interfaces/http/server'); const OwnerAuthService=require('../../../../src/core/security/owner-auth-service');
const PASSWORD='owner-metrics-test-password-2026';
async function withServer(ownerMetrics, run, authOptions = {}, writeOutcome = null, accessEvents = []) {
  const activityEvents = [];
  const activityAudit = {
    recordAuthenticationOutcome(outcome) {
      if (writeOutcome) return writeOutcome(outcome);
      activityEvents.push({ eventType: 'authentication', outcome });
    },
    async recordServerError() { activityEvents.push({ eventType: 'server_error' }); },
    async listRecent() {
      return activityEvents.slice().reverse().map((event, index) => ({
        ...event, eventId: String(index), timestamp: '2026-12-18T12:00:00.000Z',
        route: event.eventType === 'authentication' ? '/authentication' : '/server-error',
        method: event.eventType === 'authentication' ? 'AUTH' : 'SERVER',
        statusCode: event.eventType === 'server_error' ? 500 : 0,
        durationMs: 0, authenticationOutcome: event.outcome || 'not_evaluated'
      }));
    }
  };
  const server = createServer({
    memoryRoutes: {}, agentRoutes: {}, ownerAuth: new OwnerAuthService({ password: PASSWORD, ...authOptions }),
    ownerMetrics, activityAudit,
    accessAudit: { async record(event) { accessEvents.push(event); }, async listRecent() { return []; } }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  try { await run(origin, activityEvents); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
async function login(origin){const r=await fetch(origin+'/owner/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password:PASSWORD})});assert.equal(r.status,200);await r.arrayBuffer();return r.headers.get('set-cookie').split(';',1)[0];}
test('owner metrics is owner-only and exposes aggregate counts with independent explicit windows',async()=>{
 const ownerMetrics={async getSnapshot(){return {apiVersion:1,generatedAt:'2026-12-18T12:00:00.000Z',windows:{accountState:{asOf:'2026-12-18T12:00:00.000Z'},newAccounts:{since:'2026-12-11T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'},authentication:{since:'2026-12-17T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'},serverErrors:{since:'2026-12-17T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'}},summary:{registeredAccounts:8,newAccountsLast7Days:2,disabledAccounts:1,successfulLogins:12,failedLogins:3,serverErrors:2}};}};
 await withServer(ownerMetrics,async origin=>{const denied=await fetch(origin+'/owner/metrics');assert.equal(denied.status,401);await denied.arrayBuffer();const cookie=await login(origin);const r=await fetch(origin+'/owner/metrics',{headers:{Cookie:cookie}});assert.equal(r.status,200);const body=await r.json();assert.deepEqual(body.summary,{registeredAccounts:8,newAccountsLast7Days:2,disabledAccounts:1,successfulLogins:12,failedLogins:3,serverErrors:2});assert.equal(body.windows.authentication.since,'2026-12-17T12:00:00.000Z');assert.equal(Object.hasOwn(body,'users'),false);assert.doesNotMatch(JSON.stringify(body),/email|username|userId|execution|memory/i);});
});
test('owner metrics fails closed without exposing internal errors',async()=>{
 await withServer({async getSnapshot(){throw Error('PRIVATE_ACCOUNT_SENTINEL');}},async origin=>{const cookie=await login(origin);const r=await fetch(origin+'/owner/metrics',{headers:{Cookie:cookie}});assert.equal(r.status,503);const body=await r.json();assert.deepEqual(body,{ok:false,code:'OWNER_METRICS_UNAVAILABLE'});assert.equal(JSON.stringify(body).includes('PRIVATE_ACCOUNT_SENTINEL'),false);});
});
test('dashboard metrics rendering only uses account and server activity counts',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../../../../src/interfaces/http/owner-dashboard.html'),'utf8');const script=fs.readFileSync(path.join(__dirname,'../../../../src/interfaces/http/owner-dashboard.js'),'utf8');
 assert.match(html,/metrics-summary/);assert.match(script,/registeredAccounts/);assert.match(script,/successfulLogins/);assert.doesNotMatch(html,/user-metrics-rows|معرّف المستخدم|مقاييس المستخدمين/);assert.match(script,/request\('\/owner\/metrics'/);const metrics = script.slice(script.indexOf('  async function loadMetrics()'), script.indexOf('  async function loadApprovals()')); assert.doesNotMatch(metrics,/userMetrics|userId|taskCount|execution/i);
});
test('owner activity endpoint exposes only minimal auth and server-error events', async () => {
  await withServer({ async getSnapshot() { throw new Error('internal'); } }, async (origin, events) => {
    const cookie = await login(origin);
    const missing = await fetch(origin + '/owner/not-found', { headers: { Cookie: cookie } });
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
    assert.deepEqual(events, [{ eventType: 'authentication', outcome: 'owner_login_success' }]);

    const failedMetrics = await fetch(origin + '/owner/metrics', { headers: { Cookie: cookie } });
    assert.equal(failedMetrics.status, 503);
    await failedMetrics.arrayBuffer();
    assert.deepEqual(events, [
      { eventType: 'authentication', outcome: 'owner_login_success' },
      { eventType: 'server_error' }
    ]);

    const activity = await fetch(origin + '/owner/activity', { headers: { Cookie: cookie } });
    assert.equal(activity.status, 200);
    const body = await activity.json();
    assert.equal(body.events.length, 2);
    assert.deepEqual(body.events.map(event => event.route), ['/server-error', '/authentication']);
    assert.doesNotMatch(JSON.stringify(body), /password|token|username|email|userId|sourceIp|userAgent/i);
  });
});

test('owner metrics gets no tenant, principal, or device data and uses the account-side activity store', async () => {
  const app = fs.readFileSync(path.join(__dirname, '../../../../app.js'), 'utf8');
  const activityStore = app.match(/const ownerActivityRepository =[\s\S]*?\n  \);/)?.[0];
  assert.ok(activityStore);
  assert.match(activityStore, /join\(websiteDataDir, 'server-activity\.jsonl'\)/);
  await withServer({
    async getSnapshot(...args) {
      assert.deepEqual(args, []);
      return {
        apiVersion: 1,
        generatedAt: '2026-12-18T12:00:00.000Z',
        windows: {
          accountState: { asOf: '2026-12-18T12:00:00.000Z' },
          newAccounts: { since: '2026-12-11T12:00:00.000Z', until: '2026-12-18T12:00:00.000Z' },
          authentication: { since: '2026-12-17T12:00:00.000Z', until: '2026-12-18T12:00:00.000Z' },
          serverErrors: { since: '2026-12-17T12:00:00.000Z', until: '2026-12-18T12:00:00.000Z' }
        },
        summary: {
          registeredAccounts: 0, newAccountsLast7Days: 0, disabledAccounts: 0,
          successfulLogins: 0, failedLogins: 0, serverErrors: 0
        }
      };
    }
  }, async origin => {
    const cookie = await login(origin);
    const response = await fetch(origin + '/owner/metrics', { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  });
});

test('owner authentication counts a credential rejection but excludes a rate-limited request', async () => {
  await withServer(null, async (origin, events) => {
    for (const expectedStatus of [401, 429]) {
      const response = await fetch(origin + '/owner/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'incorrect fixture password' })
      });
      assert.equal(response.status, expectedStatus);
      await response.arrayBuffer();
    }
    assert.deepEqual(events, [{ eventType: 'authentication', outcome: 'owner_login_failed' }]);
  }, { maxFailures: 1 });
});

test('dashboard displays an as-of account total and separate authentication and server error windows', () => {
  const script = fs.readFileSync(path.join(__dirname, '../../../../src/interfaces/http/owner-dashboard.js'), 'utf8');
  assert.match(script, /إجمالي الحسابات · الآن/);
  assert.match(script, /windows\.authentication\.since/);
  assert.match(script, /windows\.serverErrors\.since/);
  assert.match(script, /windows\.serverErrors\.until/);
});


test('Runtime logs authentication activity write failures without changing the login response', async t => {
  const captured = [];
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (file, contents, ...options) => {
    if (path.basename(file) === 'orient.log') {
      captured.push(JSON.parse(contents));
      return;
    }
    return append(file, contents, ...options);
  });
  const detail = 'private-runtime-audit-error-fixture';
  await withServer(null, async origin => {
    for (const [password, expected] of [['incorrect fixture password', 401], [PASSWORD, 200]]) {
      const response = await fetch(origin + '/owner/login', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      assert.equal(response.status, expected);
      await response.arrayBuffer();
    }
  }, {}, outcome => {
    if (outcome === 'owner_login_success') throw new Error(detail);
    return Promise.reject(new Error(detail));
  });
  assert.deepEqual(captured.map(({ level, message, code }) => ({ level, message, code })), [
    { level: 'ERROR', message: 'Authentication activity write failed', code: 'AUTHENTICATION_ACTIVITY_WRITE_FAILED' },
    { level: 'ERROR', message: 'Authentication activity write failed', code: 'AUTHENTICATION_ACTIVITY_WRITE_FAILED' }
  ]);
  assert.equal(JSON.stringify(captured).includes(detail), false);
});

async function openDashboard(responses, storage = new Map()) {
  const vm = require('node:vm');
  const nodes = new Map();
  const element = tag => ({
    tag, children: [], textContent: '', handlers: {},
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children = []; },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    classList: { toggle() {} }
  });
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element('fixture'));
      return nodes.get(id);
    },
    createElement: element
  };
  const requests = [];
  const script = fs.readFileSync(require.resolve('../../../../src/interfaces/http/owner-dashboard.js'), 'utf8');
  vm.runInNewContext(script, {
    document, sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}, setInterval: () => 1, window: { confirm: () => true },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const response = url === '/owner/session' ? { csrfToken: 'fixture-csrf' } : responses[url];
      if (typeof response === 'function') return response();
      return { ok: true, json: async () => response || {} };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  return { requests, nodes };
}

test('owner dashboard access audit renders request IP, path and HTTP status from its own endpoint', async () => {
  const { nodes, requests } = await openDashboard({
    '/owner/audit': { events: [{
      timestamp: '2026-12-18T12:00:00.000Z', sourceIp: '192.0.2.4', route: '/agent',
      method: 'POST', statusCode: 403, authenticationOutcome: 'not_evaluated', durationMs: 2
    }] }
  });
  assert.ok(requests.some(request => request.url === '/owner/audit'));
  assert.ok(!requests.some(request => request.url === '/owner/activity'));
  const cells = nodes.get('audit-rows').children[0].children.map(cell => cell.textContent);
  assert.deepEqual(cells.slice(1, 5), ['192.0.2.4', '/agent', 'POST', '403']);
});

test('owner approvals preview the file and gate resume on hash validation while allowing cancellation', async () => {
  const html = fs.readFileSync(require.resolve('../../../../src/interfaces/http/owner-dashboard.html'), 'utf8');
  assert.match(html, /id="approval-items"/);
  assert.match(html, /سباق الكتابة المتزامنة/);
  const expected = 'a'.repeat(64);
  const proposed = 'b'.repeat(64);
  const change = {
    action: 'update', path: 'example.txt', expectedContentSha256: expected, proposedContentSha256: proposed,
    proposedContent: 'review this file content', contentHashValid: true
  };
  const summary = {
    kind: 'file_change', changeCount: 1, changes: [change], reviewNotice: 'Concurrent write warning'
  };
  let confirmDecision;
  const decisionSaved = new Promise(resolve => { confirmDecision = resolve; });
  const { nodes, requests } = await openDashboard({
    '/owner/approvals/approved-id/decision': () => decisionSaved,
    '/owner/approvals?limit=50': { approvals: [
      { executionId: 'valid', approvalId: 'approved-id', summary },
      { executionId: 'invalid', summary: { ...summary, changes: [{ ...change, contentHashValid: false }] } }
    ] }
  });
  const [valid, invalid] = nodes.get('approval-items').children;
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const visible = flatten(valid).map(node => node.textContent);
  assert.ok(visible.includes(change.proposedContent));
  assert.ok(visible.includes(summary.reviewNotice));
  assert.ok(visible.some(value => value.includes(expected) && value.includes(proposed)));
  const [approve] = flatten(valid).filter(node => node.tag === 'button');
  const [blocked, cancel] = flatten(invalid).filter(node => node.tag === 'button');
  assert.equal(approve.disabled, false);
  assert.equal(blocked.disabled, true);
  const approval = approve.handlers.click();
  assert.deepEqual(requests.filter(request => request.options.method === 'POST').map(request => request.url), [
    '/owner/approvals/approved-id/decision'
  ]);
  confirmDecision({ ok: true, json: async () => ({ ok: true }) });
  await approval;
  await cancel.handlers.click();
  const mutations = requests.filter(request => request.options.method === 'POST');
  assert.deepEqual(mutations.map(({ url, options }) => [
    url, options.headers['X-ORIENT-CSRF'], JSON.parse(options.body)
  ]), [
    ['/owner/approvals/approved-id/decision', 'fixture-csrf', { executionId: 'valid', decision: 'approved' }],
    ['/owner/executions/valid/resume', 'fixture-csrf', { approval: { approvalId: 'approved-id' } }],
    ['/owner/executions/invalid/cancel', 'fixture-csrf', { reason: 'owner_rejected' }]
  ]);
});

async function clickConflictingApproval({ status = 409, code = 'APPROVAL_DECISION_CONFLICT', recorded }) {
  const decisionPath = '/owner/approvals/prior-approval/decision';
  const recordedPath = decisionPath + '?executionId=pending-write';
  const resumePath = '/owner/executions/pending-write/resume';
  const { nodes, requests } = await openDashboard({
    '/owner/approvals?limit=50': { approvals: [{
      approvalId: 'prior-approval', executionId: 'pending-write',
      summary: { kind: 'file_change', changeCount: 1, changes: [{
        action: 'create', path: 'reviewed.txt', proposedContent: 'reviewed',
        proposedContentSha256: 'a'.repeat(64), contentHashValid: true
      }] }
    }] },
    [decisionPath]: () => ({ ok: false, status, json: async () => ({ code, message: 'Decision write failed' }) }),
    [recordedPath]: { decision: recorded }
  });
  const approve = nodes.get('approval-items').children[0].children
    .flatMap(child => child.children).find(node => node.textContent === 'موافقة واستئناف');
  assert.equal(approve.disabled, false);
  await approve.handlers.click();
  const calls = requests.filter(({ url }) => [decisionPath, recordedPath, resumePath].includes(url));
  assert.deepEqual(JSON.parse(calls[0].options.body), { executionId: 'pending-write', decision: 'approved' });
  assert.equal(calls[0].options.headers['X-ORIENT-CSRF'], 'fixture-csrf');
  return { calls, decisionPath, recordedPath, resumePath, message: nodes.get('approval-status').textContent };
}

test('owner dashboard resumes an approved decision recorded by a previous session after a 409 conflict', async () => {
  const { calls, decisionPath, recordedPath, resumePath } = await clickConflictingApproval({ recorded: 'approved' });
  assert.deepEqual(calls.map(({ url, options }) => [options.method, url]), [
    ['POST', decisionPath], ['GET', recordedPath], ['POST', resumePath]
  ]);
  assert.deepEqual(JSON.parse(calls[2].options.body), { approval: { approvalId: 'prior-approval' } });
  assert.equal(calls[2].options.headers['X-ORIENT-CSRF'], 'fixture-csrf');
});

test('owner dashboard reports a previously rejected decision and never sends resume', async () => {
  const { calls, decisionPath, recordedPath, message } = await clickConflictingApproval({ recorded: 'rejected' });
  assert.deepEqual(calls.map(({ url, options }) => [options.method, url]), [
    ['POST', decisionPath], ['GET', recordedPath]
  ]);
  assert.match(message, /رُفضت الموافقة سابقًا/);
});

test('owner dashboard stops after unrelated decision errors without reading or resuming', async () => {
  for (const failure of [
    { code: 'APPROVAL_EXECUTION_MISMATCH' },
    { status: 503, code: 'APPROVAL_DECISION_UNAVAILABLE' }
  ]) {
    const { calls, decisionPath, message } = await clickConflictingApproval(failure);
    assert.deepEqual(calls.map(({ url, options }) => [options.method, url]), [['POST', decisionPath]]);
    assert.equal(message, 'Decision write failed');
  }
});

test('the security center retains its authenticated session badge and Runtime shortcuts', () => {
  const html = fs.readFileSync(require.resolve('../../../../src/interfaces/http/owner-dashboard.html'), 'utf8');
  assert.match(html, /<h2[^>]*>مركز الأمان<\/h2>/);
  assert.match(html, /id="session-status"[^>]*>الجلسة محمية</);
  for (const route of ['dashboard', 'workbench', 'chat']) {
    assert.match(html, new RegExp('id="' + route + '-link"[^>]*href="/' + route + '"'));
  }
  for (const control of ['refresh', 'logout']) {
    assert.equal([...html.matchAll(new RegExp('id="' + control + '"', 'g'))].length, 1);
  }
});

test('authorized dashboard polling leaves the access log unchanged while denials still have an audit event', async () => {
  const accessEvents = [];
  await withServer({ async getSnapshot() { throw new Error('fixture metrics failure'); } }, async origin => {
    const cookie = await login(origin);
    const denied = await fetch(origin + '/owner/audit');
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    for (let index = 0; index < 2; index++) {
      for (const [route, status] of [['/owner/audit', 200], ['/owner/metrics', 503]]) {
        const response = await fetch(origin + route + '?poll=1', { headers: { Cookie: cookie } });
        assert.equal(response.status, status);
        await response.arrayBuffer();
      }
    }
    const other = await fetch(origin + '/owner/session', { headers: { Cookie: cookie } });
    assert.equal(other.status, 200);
    await other.arrayBuffer();
    assert.deepEqual(accessEvents.map(event => [event.route, event.statusCode]), [
      ['/owner/login', 200], ['/owner/audit', 401], ['/owner/session', 200]
    ]);
  }, {}, null, accessEvents);
});

test('typed project rollback and unknown resume failures do not re-enable consumed approvals', async () => {
  const receiptRef = 'a'.repeat(64);
  for (const [kind,code,expected] of [
    ['rolled_back','PROJECT_EXECUTION_ROLLED_BACK',/فشل التنفيذ وأُعيدت الملفات/],
    ['unknown','PROJECT_EXECUTION_OUTCOME_UNKNOWN',/تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب/]
  ]) {
    const approval = { approvalId:'a1',executionId:'e1',summary:{kind:'file_change',changeCount:1,changes:[
      {action:'create',path:'reviewed.txt',proposedContent:'reviewed',proposedContentSha256:receiptRef,contentHashValid:true}
    ]}};
    const {nodes,requests} = await openDashboard({
      '/owner/approvals?limit=50': {approvals:[approval]},
      '/owner/executions/e1/resume': () => ({ok:false,status:409,json:async () => ({
        ok:false,code,message:'PRIVATE_ERROR',retryable:false,task:{id:'e1',status:'failed',
          projectOutcome:{kind,receiptRef:kind==='rolled_back'?receiptRef:'PRIVATE_PATH'}}
      })})
    });
    const buttons = nodes.get('approval-items').children[0].children.flatMap(child=>child.children).filter(node=>node.tag==='button');
    assert.equal(buttons[0].disabled,false);
    await buttons[0].handlers.click();
    assert.match(nodes.get('approval-status').textContent,expected);
    assert.doesNotMatch(nodes.get('approval-status').textContent,/PRIVATE_ERROR|PRIVATE_PATH/);
    if(kind==='rolled_back') assert.match(nodes.get('approval-status').textContent,new RegExp(receiptRef));
    assert.equal(buttons[0].disabled,true);
    assert.equal(buttons[1].disabled,true);
    assert.equal(requests.filter(request=>request.url==='/owner/executions/e1/resume').length,1);
    assert.ok(requests.filter(request=>request.url==='/owner/approvals?limit=50').length>=2);
    const refreshed = nodes.get('approval-items').children[0]?.children.flatMap(child=>child.children).filter(node=>node.tag==='button') || [];
    assert.ok(refreshed.every(button=>button.disabled===true));
  }
});

test('owner approval unconfirmed result disables repeat across stale refresh and reload',async()=>{
 const storage=new Map();
 const routes={
   '/owner/approvals?limit=50':{approvals:[{approvalId:'a1',executionId:'e1',summary:{kind:'file_change',changeCount:1,changes:[{action:'create',path:'review.txt',proposedContent:'PRIVATE_PROMPT',proposedContentSha256:'a'.repeat(64),contentHashValid:true}]}}]},
   '/owner/executions/e1/resume':()=>({ok:false,status:503,json:async()=>({ok:false,code:'PROJECT_EXECUTION_STATUS_UNCONFIRMED',retryable:false,message:'RAW_PRIVATE'})}),
   '/executions/e1':{executionId:'e1',status:'running'}
 };
 const buttons=nodes=>nodes.get('approval-items').children[0].children.flatMap(el=>el.children).filter(el=>el.tag==='button');
 const h=await openDashboard(routes,storage);
 const [approve,cancel]=buttons(h.nodes);
 await approve.handlers.click();
 assert.match(h.nodes.get('approval-status').textContent,/لا تكرّر الطلب/);
 assert.equal(approve.disabled,true);assert.equal(cancel.disabled,true);
 await approve.handlers.click();
 assert.equal(h.requests.filter(r=>r.url==='/owner/executions/e1/resume').length,1);
 assert.deepEqual([...storage], [['orient.approvals.unconfirmed.v1',JSON.stringify([['a1','e1']])]]);
 assert.doesNotMatch(JSON.stringify([...storage]),/PRIVATE_PROMPT|RAW_PRIVATE/);
 const reload=await openDashboard(routes,storage);
 const [a,b]=buttons(reload.nodes);
 assert.equal(a.disabled,true);assert.equal(b.disabled,true);
 await a.handlers.click();
 assert.equal(reload.requests.filter(r=>r.options.method==='POST').length,0);
});
