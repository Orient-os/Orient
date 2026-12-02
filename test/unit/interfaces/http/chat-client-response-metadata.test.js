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
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    let payload = {};
    if (url === '/owner/session') payload = { csrfToken: 'csrf' };
    else if (url === '/owner/chat/history') payload = init.method === 'DELETE' ? { cleared: true } : { messages: [] };
    else if (url === '/owner/profile') payload = { profile: {} };
    else if (url === '/owner/chat' && init.method === 'POST') payload = { task: { id: 'task-one', status: 'running' } };
    else if (url.startsWith('/api/v1/tasks/') && url.endsWith('/events?limit=50')) payload = { items: [] };
    else if (url.startsWith('/api/v1/tasks/')) payload = { task: { id: 'task-one', status: options.taskStatus || 'completed' } };
    else if (url.startsWith('/owner/chat/') && url.endsWith('/response')) payload = { apiVersion: 'v1', assistant: { status: 'unavailable' } };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  const windowListeners = {};
  const window = {
    confirm: () => true,
    location: { replace() {} },
    addEventListener: (type, callback) => { (windowListeners[type] ||= []).push(callback); }
  };
  const context = {
    document, window, fetch, crypto: { randomUUID: () => 'idempotency-key' },
    EventSource: options.noEventSource ? undefined : FakeEventSource,
    matchMedia: () => ({ matches: true }),
    setTimeout, clearTimeout, setInterval, clearInterval,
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
    elements, calls, bubble, windowListeners,
    eventSources: FakeEventSource.instances,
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

  await t.test('timeout clears deltas and uses the existing polling path once', async () => {
    const h = await makeHarness();
    stream(h).emit('delta', { text: 'partial' });
    stream(h).emit('timeout');
    await h.settle();
    assert.equal(liveAnswer(h)?.textContent, '');
    assert.equal(h.calls.filter(call => call.url === '/api/v1/tasks/task-one').length, 1);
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

  await t.test('onerror before a frame closes SSE and falls back to polling once', async () => {
    const h = await makeHarness();
    stream(h).fail();
    await h.settle();
    assert.equal(stream(h).closeCalls, 1);
    assert.equal(h.eventSources.length, 1);
    assert.equal(h.calls.filter(call => call.url === '/api/v1/tasks/task-one').length, 1);
  });

  await t.test('onerror after final does not start polling fallback', async () => {
    const h = await makeHarness();
    stream(h).emit('final', { text: 'final' });
    await h.settle();
    const pollsBeforeError = h.calls.filter(call => call.url === '/api/v1/tasks/task-one').length;
    stream(h).fail();
    await h.settle();
    assert.equal(h.calls.filter(call => call.url === '/api/v1/tasks/task-one').length, pollsBeforeError);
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

  await t.test('delta display is bounded at 100000 characters and final remains authoritative', async () => {
    const h = await makeHarness();
    const oversized = 'x'.repeat(100001);
    stream(h).emit('delta', { text: oversized });
    assert.ok((liveAnswer(h)?.textContent || '').length <= 100000);
    stream(h).emit('final', { text: 'final after limit' });
    assert.equal(liveAnswer(h)?.textContent, 'final after limit');
  });

  await t.test('missing EventSource falls back to polling', async () => {
    const h = await makeHarness({ noEventSource: true });
    assert.equal(h.eventSources.length, 0);
    await h.settle();
    assert.equal(h.calls.filter(call => call.url === '/api/v1/tasks/task-one').length, 1);
  });
});

