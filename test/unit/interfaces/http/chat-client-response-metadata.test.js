'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clientPath = path.join(__dirname, '..', '..', '..', '..', 'src', 'interfaces', 'http', 'chat.js');
const source = fs.readFileSync(clientPath, 'utf8');

test('chat client renders approval-required state from the versioned Runtime response', () => {
  assert.ok(source.includes('response.approvalRequired === true'));
  assert.ok(source.includes("setAttribute('role', 'status')"));
  assert.ok(source.includes('مركز المالك لمراجعة طلب الموافقة'));
});

test('chat client renders bounded evidence references without interpreting server data as HTML', () => {
  assert.ok(source.includes('response.evidenceReferences.slice(0, 100)'));
  assert.ok(source.includes("typeof reference.id !== 'string'"));
  assert.ok(source.includes("typeof reference.type !== 'string'"));
  assert.ok(source.includes("item.textContent = label + ' · ' + reference.type + ' · ' + reference.id"));
  assert.ok(!source.includes('item.innerHTML'));
});

test('chat client refreshes response metadata during task monitoring', () => {
  assert.ok(source.includes('renderResponseMetadata(bubble, response)'));
  assert.ok(source.includes("response?.apiVersion === 'v1'"));
});

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.files = [];
    this.classList = {
      add: (...names) => { this.className = Array.from(new Set((this.className + ' ' + names.join(' ')).trim().split(/\s+/))).join(' '); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => name && !names.includes(name)).join(' '); },
      toggle: (name, force) => {
        const has = this.className.split(/\s+/).includes(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next && !has) this.classList.add(name);
        if (!next && has) this.classList.remove(name);
        return next;
      },
      contains: name => this.className.split(/\s+/).includes(name)
    };
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === 'object') {
        node.parentNode = this;
        this.children.push(node);
      }
    }
  }
  appendChild(node) { this.append(node); return node; }
  get childElementCount() { return this.children.length; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    this.children.forEach(node => { node.parentNode = null; });
    this.children = [];
    this.textContent = '';
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, callback) {
    (this.listeners[type] ||= []).push(callback);
  }
  async dispatch(type, event = {}) {
    for (const callback of this.listeners[type] || []) await callback({ preventDefault() {}, target: this, ...event });
  }
  querySelector(selector) {
    const match = node => selector[0] === '.'
      ? String(node.className || '').split(/\s+/).includes(selector.slice(1))
      : node.tagName === selector.toUpperCase();
    for (const child of this.children) {
      if (match(child)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children) {
        if (selector[0] === '.' ? String(child.className || '').split(/\s+/).includes(selector.slice(1)) : child.tagName === selector.toUpperCase()) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  scrollIntoView() {}
  focus() {}
  requestSubmit() { void this.dispatch('submit'); }
}

class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closeCalls = 0;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  emit(type, payload = {}) {
    for (const callback of this.listeners[type] || []) callback({ data: JSON.stringify(payload) });
  }
  close() { this.closeCalls += 1; }
  fail() { this.onerror?.(new Error('network failure')); }
}

async function makeHarness(options = {}) {
  FakeEventSource.instances = [];
  const elements = new Map();
  const ids = [
    'connection', 'dot', 'composer-status', 'welcome', 'chat', 'files', 'message',
    'work-mode', 'send', 'attachments', 'counter', 'clear-history', 'profile-save',
    'composer', 'profile-mode', 'profile-preferences', 'profile-status'
  ];
  for (const id of ids) elements.set(id, new FakeElement(id === 'composer' ? 'form' : 'div'));
  elements.get('message').value = 'hello';
  elements.get('work-mode').value = 'strict';
  const document = {
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, new FakeElement());
      return elements.get(id);
    },
    createElement: tag => new FakeElement(tag),
    querySelectorAll: () => []
  };
  const calls = [];
  const timers = [];
  let taskPollCount = 0;
  let responsePollCount = 0;
  let releaseResponse;
  const responseGate = options.deferResponse
    ? new Promise(resolve => { releaseResponse = resolve; })
    : null;
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    let payload = {};
    if (url === '/owner/session') payload = { csrfToken: 'csrf' };
    else if (url === '/owner/chat/history') payload = init.method === 'DELETE' ? { cleared: true } : { messages: [] };
    else if (url === '/owner/profile') payload = { profile: {} };
    else if (url === '/owner/chat' && init.method === 'POST') {
      if (options.postFailure) return { ok: false, status: options.postFailureStatus || 409, text: async () => JSON.stringify(options.postFailure) };
      payload = { task: { id: 'task-one', status: 'running' } };
    }
    else if (url.startsWith('/api/v1/tasks/') && url.endsWith('/events?limit=50')) payload = { items: [] };
    else if (url === '/api/v1/tasks/task-one' && options.taskStatusHttpStatus) {
      return { ok: false, status: options.taskStatusHttpStatus, text: async () => JSON.stringify({ message: 'not authorized' }) };
    } else if (url.startsWith('/api/v1/tasks/')) {
      const index = taskPollCount++;
      payload = { task: { id: 'task-one', status: options.taskStatuses?.[index] || options.taskStatus || 'completed', projectOutcome: options.projectOutcome } };
    } else if (url.startsWith('/owner/chat/') && url.endsWith('/response')) {
      if (responseGate) await responseGate;
      const index = responsePollCount++;
      const responseText = options.responseTexts?.[index] ?? options.responseText;
      payload = {
        apiVersion: 'v1',
        task: { id: 'task-one', status: options.taskStatus, projectOutcome: options.responseOutcome },
        assistant: {
          status: options.responseStatuses?.[index] || options.responseStatus || (responseText ? 'available' : 'unavailable'),
          ...(typeof responseText === 'string' ? { text: responseText } : {})
        }
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  const windowListeners = {};
  const window = {
    confirm: () => true,
    location: { replace() {} },
    addEventListener: (type, callback) => { (windowListeners[type] ||= []).push(callback); }
  };
  const storage = options.storage || new Map();
  const context = {
    sessionStorage:{getItem:key=>storage.get(key)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    document, window, fetch, crypto: { randomUUID: () => 'idempotency-key' },
    EventSource: options.noEventSource ? undefined : FakeEventSource,
    matchMedia: () => ({ matches: true }),
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout: () => {}, setInterval, clearInterval,
    Date, Promise, Set, Map, Array, Object, String, Number, Math, JSON, Error,
    console
  };
  vm.runInNewContext(source, context, { filename: 'chat.js' });
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await elements.get('composer').dispatch('submit');
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const bubble = elements.get('chat').children.find(child => String(child.className).includes('runtime'));
  return {
    elements, calls, bubble, windowListeners, storage,
    eventSources: FakeEventSource.instances,
    resolveResponse: () => releaseResponse?.(),
    timersPending: () => timers.length,
    async advanceTimer() {
      const timer = timers.shift();
      assert.ok(timer, 'expected a scheduled polling timer');
      assert.equal(timer.delay, 1800);
      timer.callback();
      await this.settle();
    },
    async settle() {
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

function liveAnswer(harness) {
  return harness.bubble?.querySelector('.live-answer') || null;
}

function stream(harness) {
  assert.ok(harness.eventSources[0], 'expected owner chat EventSource to be opened after task creation');
  return harness.eventSources[0];
}

test('owner chat SSE client behavior', async t => {
  await t.test('delta, delta, final displays the final text once', async () => {
    const h = await makeHarness();
    assert.equal(h.eventSources.length, 1);
    const es = h.eventSources[0];
    es.emit('delta', { text: 'first ' });
    es.emit('delta', { text: 'second' });
    es.emit('final', { text: 'complete answer' });
    assert.equal(liveAnswer(h)?.textContent, 'complete answer');
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
    assert.equal(es.closeCalls, 1);
  });

  await t.test('a final answer replaces different partial deltas', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'partial text' });
    stream(h).emit('final', { text: 'authoritative final' });
    assert.equal(liveAnswer(h)?.textContent, 'authoritative final');
    assert.doesNotMatch(liveAnswer(h)?.textContent || '', /partial/);
  });

  await t.test('unavailable clears deltas and displays the no-answer message', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'partial' });
    stream(h).emit('unavailable');
    assert.equal(liveAnswer(h)?.textContent, 'مفيش إجابة نهائية متاحة.');
    assert.equal(stream(h).closeCalls, 1);
  });

  await t.test('pending clears deltas and displays the pending or approval message', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'partial' });
    stream(h).emit('pending');
    assert.match(liveAnswer(h)?.textContent || '', /معلقة|موافقة/);
    assert.equal(stream(h).closeCalls, 1);
  });

  await t.test('timeout clears deltas and displays the response fallback once', async () => {
    const h = await makeHarness({ responseText: 'answer from response after timeout', deferResponse: true });
    stream(h).emit('delta', { text: 'partial' });
    stream(h).emit('timeout');
    h.resolveResponse();
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, 'answer from response after timeout');
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
    assert.equal(stream(h).closeCalls, 1);
  });

  await t.test('error frame displays a generic message, closes, and does not reconnect', async () => {
    const h = await makeHarness();
    stream(h).emit('error', { code: 'STREAM_FAILED' });
    stream(h).fail();
    await h.settle();
    assert.match(liveAnswer(h)?.textContent || '', /تعذر|مؤقتًا|الاتصال/);
    assert.equal(stream(h).closeCalls, 1);
    assert.equal(h.eventSources.length, 1);
  });

  await t.test('onerror before a frame closes SSE and displays the response fallback once', async () => {
    const h = await makeHarness({ responseText: 'answer from response after transport error', deferResponse: true });
    stream(h).fail();
    h.resolveResponse();
    await h.settle();
    assert.equal(stream(h).closeCalls, 1);
    assert.equal(h.eventSources.length, 1);
    assert.equal(liveAnswer(h)?.textContent, 'answer from response after transport error');
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
  });

  await t.test('response text does not render a second answer after the SSE final frame', async () => {
    const h = await makeHarness({ responseText: 'different response fallback text', deferResponse: true });
    stream(h).emit('final', { text: 'authoritative stream final' });
    h.resolveResponse();
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, 'authoritative stream final');
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
    stream(h).fail();
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, 'authoritative stream final');
  });

  await t.test('HTML-looking delta is rendered literally without creating elements', async () => {
    const h = await makeHarness();
    const payload = '<img src=x onerror=alert(1)>';
    stream(h).emit('delta', { text: payload });
    assert.equal(liveAnswer(h)?.textContent, payload);
    assert.equal(h.bubble.querySelector('img'), null);
  });

  await t.test('mixed Arabic and English answer element uses automatic direction', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'مرحبا ORIENT' });
    assert.equal(liveAnswer(h)?.getAttribute('dir'), 'auto');
  });

  await t.test('EventSource URL is exact and contains no query token', async () => {
    const h = await makeHarness();
    assert.equal(stream(h).url, '/owner/chat/task-one/stream');
    assert.equal(stream(h).url.includes('?'), false);
  });

  await t.test('progress frame updates the task state line with textContent', async () => {
    const h = await makeHarness();
    stream(h).emit('progress', { text: 'جارٍ تحليل الطلب' });
    assert.equal(h.bubble.querySelector('.task-state')?.textContent, 'جارٍ تحليل الطلب');
  });

  await t.test('failed and cancelled status frames close the stream and show the status', async () => {
    for (const status of ['failed', 'cancelled']) {
      const h = await makeHarness();
      stream(h).emit('status', { status });
      assert.match(h.bubble.querySelector('.task-state')?.textContent || '', /فشل|أُلغي|failed|cancelled/);
      assert.equal(stream(h).closeCalls, 1);
    }
  });

  await t.test('pagehide closes the active EventSource', async () => {
    const h = await makeHarness();
    const es = stream(h);
    for (const callback of h.windowListeners.pagehide || []) callback();
    assert.equal(es.closeCalls, 1);
  });

  await t.test('a new message and clearing history close the previous stream', async () => {
    const h = await makeHarness();
    const first = stream(h);
    h.elements.get('message').value = 'second message';
    await h.elements.get('composer').dispatch('submit');
    await h.settle();
    assert.equal(first.closeCalls, 1);
    const second = h.eventSources[1];
    assert.ok(second);
    await h.elements.get('clear-history').dispatch('click');
    await h.settle();
    assert.equal(second.closeCalls, 1);
  });

  await t.test('two deltas crossing the 100000 character cap preserve the accepted prefix', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'x'.repeat(60000) });
    stream(h).emit('delta', { text: 'y'.repeat(60000) });
    assert.equal((liveAnswer(h)?.textContent || '').length, 60000);
    assert.equal(liveAnswer(h)?.textContent, 'x'.repeat(60000));
    stream(h).emit('final', { text: 'final after limit' });
    assert.equal(liveAnswer(h)?.textContent, 'final after limit');
  });

  await t.test('missing EventSource waits for response before creating the answer element', async () => {
    const h = await makeHarness({ noEventSource: true, responseText: 'answer without EventSource', deferResponse: true });
    assert.equal(h.eventSources.length, 0);
    assert.equal(liveAnswer(h), null);
    h.resolveResponse();
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, 'answer without EventSource');
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
  });

  await t.test('two polling passes replace a pending placeholder with the real response exactly once', async () => {
    const h = await makeHarness({
      noEventSource: true,
      taskStatuses: ['running', 'completed'],
      responseStatuses: ['pending', 'available'],
      responseTexts: [undefined, 'real answer from second poll']
    });
    const section = liveAnswer(h)?.parentNode;
    assert.equal(liveAnswer(h)?.textContent, 'الإجابة ما زالت معلقة أو تحتاج إلى موافقة المالك.');
    assert.equal(section?.classList.contains('final-answer'), false);
    assert.equal(section?.classList.contains('answer-placeholder'), true);
    await h.advanceTimer();
    assert.equal(liveAnswer(h)?.textContent, 'real answer from second poll');
    assert.equal(section?.classList.contains('answer-placeholder'), false);
    assert.equal(section?.classList.contains('final-answer'), true);
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
  });

  await t.test('polling pending status does not replace deltas already arriving from SSE', async () => {
    const h = await makeHarness({ responseStatus: 'pending', deferResponse: true });
    stream(h).emit('delta', { text: 'streamed answer in progress' });
    h.resolveResponse();
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, 'streamed answer in progress');
  });

  await t.test('polling restores unavailable and failed answer messages', async () => {
    const unavailable = await makeHarness({ noEventSource: true, responseStatus: 'unavailable' });
    assert.match(liveAnswer(unavailable)?.textContent || '', /الإجابة النهائية غير متاحة/);
    const failed = await makeHarness({ noEventSource: true, responseStatus: 'failed' });
    assert.match(liveAnswer(failed)?.textContent || '', /فشل تنفيذ المهمة/);
  });

  await t.test('completed task retries a pending response and renders the later real answer once', async () => {
    const h = await makeHarness({
      noEventSource: true,
      taskStatuses: ['completed', 'completed'],
      responseStatuses: ['pending', 'available'],
      responseTexts: [undefined, 'answer after completion']
    });
    assert.equal(liveAnswer(h)?.textContent, 'الإجابة ما زالت معلقة أو تحتاج إلى موافقة المالك.');
    assert.equal(h.calls.filter(call => call.url.endsWith('/response')).length, 1);
    await h.advanceTimer();
    assert.equal(liveAnswer(h)?.textContent, 'answer after completion');
    assert.equal(h.calls.filter(call => call.url.endsWith('/response')).length, 2);
    assert.equal(h.bubble.querySelectorAll('.live-answer').length, 1);
    assert.equal(h.timersPending(), 0);
  });

  await t.test('completed task stops after three additional unavailable response attempts', async () => {
    const h = await makeHarness({
      noEventSource: true,
      taskStatus: 'completed',
      responseStatus: 'unavailable'
    });
    assert.equal(h.calls.filter(call => call.url.endsWith('/response')).length, 1);
    for (let attempt = 0; attempt < 3; attempt += 1) await h.advanceTimer();
    assert.equal(liveAnswer(h)?.textContent, 'الإجابة النهائية غير متاحة من Runtime؛ لم يتم اختلاق إجابة.');
    assert.equal(h.calls.filter(call => call.url.endsWith('/response')).length, 4);
    assert.equal(h.timersPending(), 0);
  });

  await t.test('failed task does not schedule additional response polling attempts', async () => {
    const h = await makeHarness({
      noEventSource: true,
      taskStatus: 'failed',
      responseStatus: 'unavailable'
    });
    assert.equal(h.calls.filter(call => call.url.endsWith('/response')).length, 1);
    assert.equal(h.timersPending(), 0);
  });

  await t.test('401 from task polling preserves the existing owner-session error handling', async () => {
    const h = await makeHarness({ taskStatusHttpStatus: 401 });
    await h.settle();
    assert.match(h.elements.get('connection').textContent, /انتهت الجلسة/);
    assert.match(h.bubble.querySelector('.task-state')?.querySelector('.error')?.textContent || '', /جلسة المالك/);
    assert.ok(h.elements.get('dot').classList.contains('bad'));
  });
});


test('typed project rollback replaces stale SSE success with an honest terminal description', async () => {
  const receiptRef = 'a'.repeat(64);
  const h = await makeHarness({taskStatus: 'failed', projectOutcome: {kind: 'rolled_back', receiptRef},
    responseText: 'stale success', deferResponse: true});
  stream(h).emit('final', {text: 'stale streamed success'});
  h.resolveResponse();
  await h.settle();
  assert.match(liveAnswer(h)?.textContent || '', /فشل التنفيذ وأُعيدت الملفات/);
  assert.match(liveAnswer(h)?.textContent || '', new RegExp(receiptRef));
  assert.equal(liveAnswer(h)?.parentNode.classList.contains('final-answer'), false);
  assert.doesNotMatch(liveAnswer(h)?.textContent || '', /stale/);
  assert.equal(h.timersPending(), 0);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
});

test('typed project unknown failure is not shown as pending or a retryable admission failure', async () => {
  const h = await makeHarness({ noEventSource: true, taskStatus: 'failed',
    responseOutcome: {kind:'unknown',receiptRef:'PRIVATE-PATH'}, responseStatus: 'pending' });
  assert.match(liveAnswer(h)?.textContent || '', /تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب/);
  assert.doesNotMatch(liveAnswer(h)?.textContent || '', /PRIVATE-PATH|معلقة/);
  assert.equal(h.timersPending(), 0);
  const post = await makeHarness({postFailure: {ok:false,code:'PROJECT_EXECUTION_OUTCOME_UNKNOWN',
    message:'PRIVATE_ERROR',retryable:false,task:{id:'task-one',status:'failed',projectOutcome:{kind:'unknown'}}}});
  assert.match(post.bubble.querySelector('.content').textContent, /تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب/);
  assert.doesNotMatch(post.bubble.querySelector('.content').textContent, /PRIVATE_ERROR|تعذر تأكيد قبول/);
  assert.equal(post.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(post.eventSources.length, 0);
});

test('chat unconfirmed status blocks another POST after response and reload without storing prompt', async()=>{
 const options={postFailureStatus:503,postFailure:{ok:false,code:'PROJECT_EXECUTION_STATUS_UNCONFIRMED',message:'RAW_PRIVATE',retryable:false},storage:new Map()};
 const h=await makeHarness(options);
 assert.match(h.elements.get('composer-status').textContent,/لا تكرّر الطلب/);
 assert.equal(h.elements.get('send').disabled,true);
 await h.elements.get('composer').dispatch('submit');
 assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
 assert.deepEqual([...h.storage.values()],['idempotency-key']);
 const reload=await makeHarness(options);
 assert.equal(reload.calls.filter(call=>call.method==='POST').length,0);
 assert.equal(reload.elements.get('send').disabled,true);
 assert.equal(reload.calls.filter(call=>call.url==='/owner/chat/history').length,1);
});

test('chat shows a bounded review message without a stream or automatic retry', async () => {
  const post = await makeHarness({ postFailure: { ok: false, code: 'PROJECT_EXECUTION_RECONCILIATION_CONFLICT',
    message: 'PRIVATE', retryable: false, task: { id: 'task-one', status: 'needs_review',
      review: { reason: 'reconciliation_conflict', retryable: false } } } });
  assert.match(post.bubble.querySelector('.content').textContent, /تعارض/);
  assert.doesNotMatch(post.bubble.querySelector('.content').textContent, /PRIVATE/);
  assert.equal(post.calls.filter(c => c.method === 'POST').length, 1);
  assert.equal(post.eventSources.length, 0);
});

test('review status frame ends the stream and replaces speculative output in Arabic', async () => {
  const h = await makeHarness();
  stream(h).emit('delta', { text: 'partial' });
  stream(h).emit('status', { status: 'needs_review' });
  assert.equal(stream(h).closeCalls, 1);
  assert.match(h.bubble.querySelector('.task-state').textContent, /النتيجة غير مؤكدة/);
  assert.doesNotMatch(liveAnswer(h)?.textContent || '', /partial|needs_review/);
});
