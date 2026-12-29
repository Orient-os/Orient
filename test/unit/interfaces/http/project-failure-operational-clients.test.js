'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../../../../src/interfaces/http');
const receiptRef = 'b'.repeat(64);
class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.style = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this.textContent = ''; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  setAttribute() {}
  querySelectorAll(selector) { return this.children.flatMap(child => [ ...(child.className?.split(' ').includes(selector.slice(1)) ? [child] : []), ...child.querySelectorAll(selector) ]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  dispatch(type) { return this.listeners[type]?.({preventDefault() {},target:this}); }
}
const text = element => [element.textContent, ...element.children.map(text)].join(' ');
const flatten = node => [node, ...node.children.flatMap(flatten)];
const response = (payload, status = 200) => ({ok:status<400,status,text:async()=>JSON.stringify(payload),json:async()=>payload});
const fixture = kind => ({ok:false,code:kind==='rolled_back'?'PROJECT_EXECUTION_ROLLED_BACK':'PROJECT_EXECUTION_OUTCOME_UNKNOWN',
  message:'PRIVATE_ERROR',retryable:false,task:{id:'e1',status:'failed',projectOutcome:{kind,receiptRef:kind==='rolled_back'?receiptRef:'PRIVATE_PATH'}}});
const extractScript = source => source.match(/<script>([\s\S]*?)<\/script>/i)[1];
test('operational HTML script fixture extraction is case-insensitive', () => {
  for (const tag of ['script', 'SCRIPT', 'ScRiPt']) {
    assert.equal(extractScript('<' + tag + '>fixture</' + tag + '>'), 'fixture');
  }
});
async function launch(filename, kind, storage = new Map(), resolution) {
  const nodes = new Map(), calls = [];
  const get = id=> { if(!nodes.has(id))nodes.set(id,new Element()); return nodes.get(id); };
  const uncertain = kind === 'unconfirmed';
  const payload = uncertain ? {ok:false,code:'PROJECT_EXECUTION_STATUS_UNCONFIRMED',retryable:false,message:'RAW_PRIVATE'} : kind === 'review'
    ? { ok: false, code: 'PROJECT_EXECUTION_OUTCOME_UNKNOWN', retryable: false, message: 'PRIVATE',
      task: { id: 'e1', status: 'needs_review', review: { reason: 'outcome_unknown', retryable: false } } }
    : fixture(kind);
  const task = uncertain ? {id:'e1',status:'running'} : payload.task;
  const item = {...task,executionId:'e1'};
  const source = fs.readFileSync(path.join(root,filename),'utf8');
  const script = filename.endsWith('.html') ? extractScript(source) : source;
  const context = {
    document:{getElementById:get,createElement:tag=>new Element(tag),querySelectorAll:()=>[],addEventListener(){},visibilityState:'visible'},
    window:{confirm:()=>true,crypto:{randomUUID:()=> 'fixture-request-key'},addEventListener(){}},
    sessionStorage:{setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k),getItem:k=>storage.get(k)||null},
    setInterval:()=>1, clearInterval(){}, console,
    fetch:async(url,options={})=>{
      calls.push({url,method:options.method||'GET'});
      if(url==='/owner/session')return response({csrfToken:'fixture-csrf'});
      if(options.method==='POST')return response(payload,uncertain?503:409);
      if(url.startsWith('/approvals/pending?'))return response([{approvalId:'a1',executionId:'e1'}]);
      if(url.startsWith('/executions?'))return response({executions:[item],total:1});
      if(url==='/executions/e1')return response(item);
      if(url.startsWith('/api/v1/tasks?'))return response({items:[task],page:{total:1}});
      if(url==='/api/v1/tasks/e1')return response({task: { ...task, resolution }});
      if(url.includes('/events?'))return response({items:[]});
      return response({});
    }
  };
  vm.runInNewContext(script, context);
  await new Promise(resolve=>setImmediate(resolve));
  return {get,calls,storage};
}
test('operational dashboard shows typed failure and preserves consumed approval state',async()=>{
  for (const kind of ['rolled_back','unknown']) {
    const h=await launch('dashboard.html',kind);
    const expected=kind==='rolled_back'?/فشل التنفيذ وأُعيدت الملفات/:/تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب/;
    await h.get('refreshPendingApprovals').dispatch('click');
    const approve=flatten(h.get('pendingApprovals')).find(el=>el.tag==='button');
    await approve.dispatch('click');
    assert.match(h.get('pendingApprovalsState').textContent,expected);
    assert.doesNotMatch(h.get('pendingApprovalsState').textContent,/PRIVATE_ERROR|PRIVATE_PATH/);
    assert.equal(approve.disabled,true);
    assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
    const refreshed=flatten(h.get('pendingApprovals')).find(el=>el.tag==='button');
    assert.ok(!refreshed||refreshed.disabled===true);
    assert.match(text(h.get('executionHistory')),expected);
    assert.match(h.get('executionOutput').textContent,expected);
  }
});
test('workbench typed project failure clears pending retry and shows authoritative failure', async()=>{
  for(const kind of ['rolled_back','unknown']){
    const h=await launch('workbench.js',kind);
    const expected=kind==='rolled_back'?/فشل التنفيذ وأُعيدت الملفات/:/تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب/;
    h.get('goal').value='synthetic goal';
    await h.get('taskForm').dispatch('submit');
    assert.match(h.get('submitMessage').textContent,expected);
    assert.doesNotMatch(h.get('submitMessage').textContent,/PRIVATE_ERROR|PRIVATE_PATH|أعد المحاولة/);
    assert.equal(h.storage.has('orient.workbench.pending-task.v1'),false);
    assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
    assert.match(text(h.get('taskList')),expected);
    assert.match(text(h.get('taskDetails')),expected);
  }
});

test('dashboard status unconfirmed prevents another resume across reload',async()=>{
 const storage=new Map();
 const h=await launch('dashboard.html','unconfirmed',storage);
 await h.get('refreshPendingApprovals').dispatch('click');
 const approve=flatten(h.get('pendingApprovals')).find(el=>el.tag==='button');
 await approve.dispatch('click');
 assert.match(h.get('pendingApprovalsState').textContent,/لا تكرّر الطلب/);
 assert.equal(approve.disabled,true);
 await approve.dispatch('click');
 assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 const reload=await launch('dashboard.html','unconfirmed',storage);
 await reload.get('refreshPendingApprovals').dispatch('click');
 const refreshed=flatten(reload.get('pendingApprovals')).find(el=>el.tag==='button');
 assert.equal(refreshed.disabled,true);
 await refreshed.dispatch('click');
 assert.equal(reload.calls.filter(c=>c.method==='POST').length,0);
});
test('workbench unconfirmed status retains existing key/goal and blocks submit and clear across reload',async()=>{
 const storage=new Map();
 const h=await launch('workbench.js','unconfirmed',storage);
 h.get('goal').value='synthetic goal';
 await h.get('taskForm').dispatch('submit');
 assert.match(h.get('submitMessage').textContent,/لا تكرّر الطلب/);
 assert.equal(h.get('submitTask').disabled,true);
 await h.get('clearGoal').dispatch('click');
 assert.equal(h.get('goal').value,'synthetic goal');
 await h.get('taskForm').dispatch('submit');
 assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 const reload=await launch('workbench.js','unconfirmed',storage);
 assert.equal(reload.get('goal').value,'synthetic goal');
 assert.equal(reload.get('submitTask').disabled,true);
 await reload.get('taskForm').dispatch('submit');
 assert.equal(reload.calls.filter(c=>c.method==='POST').length,0);
});

test('dashboard and workbench visibly stop on a review instead of reporting success', async () => {
  const dash = await launch('dashboard.html', 'review');
  await dash.get('refreshPendingApprovals').dispatch('click');
  const approve = flatten(dash.get('pendingApprovals')).find(el => el.tag === 'button');
  await approve.dispatch('click');
  assert.match(dash.get('pendingApprovalsState').textContent, /النتيجة غير مؤكدة/);
  assert.equal(approve.disabled, true);
  assert.match(text(dash.get('executionHistory')), /النتيجة غير مؤكدة/);
  const bench = await launch('workbench.js', 'review');
  bench.get('goal').value = 'test';
  await bench.get('taskForm').dispatch('submit');
  assert.match(bench.get('submitMessage').textContent, /النتيجة غير مؤكدة/);
  assert.match(text(bench.get('taskList')), /النتيجة غير مؤكدة/);
  assert.equal(bench.calls.filter(c => c.method === 'POST').length, 1);
});

test('workbench detail separates the original review from a dated verification', async () => {
  const checkedAt = '2026-12-29T10:11:12.000Z';
  const h = await launch('workbench.js', 'review', new Map(), { kind: 'verified', checkedAt, retryable: false });
  await h.get('taskList').children[0].dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  const detail = text(h.get('taskDetails'));
  assert.match(detail, /النتيجة غير مؤكدة/);
  assert.match(detail, /تم التحقق من التنفيذ بالأدلة/);
  const fields = Object.fromEntries(h.get('taskDetails').querySelectorAll('.detail-cell')
    .map(cell => cell.children.map(node => node.textContent)));
  assert.equal(fields['الحالة الأصلية'], 'النتيجة غير مؤكدة');
  assert.equal(fields['نتيجة المراجعة'], 'تم التحقق من التنفيذ بالأدلة');
  assert.equal(fields['وقت التحقق'], checkedAt);
  assert.equal(fields['الخطوة الحالية'], 'غير متاحة');
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 0);
});
