const test = require('node:test');
const assert = require('node:assert/strict');

const OllamaProvider = require('../../../src/infrastructure/model/ollama.provider');

test('OllamaProvider sends a local chat request and returns normalized text', async () => {
  let request = null;

  const provider = new OllamaProvider({
    baseUrl: 'http://127.0.0.1:11434',
    model: 'test-model',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        json: async () => ({
          message: { content: '{"intent":"memory.search","steps":[]}' }
        })
      };
    }
  });

  const result = await provider.complete({
    input: 'test'
  });

  assert.equal(request.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(request.options.redirect, 'error');
  assert.equal(JSON.parse(request.options.body).model, 'test-model');
  assert.equal(result.text, '{"intent":"memory.search","steps":[]}');
  assert.equal(result.provider, 'ollama.local');
});

test('OllamaProvider forwards JSON schema and function tools and normalizes tool calls', async () => {
  let requestBody;
  const provider = new OllamaProvider({
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          message: {
            content: '',
            tool_calls: [{
              function: {
                name: 'submit_orient_plan',
                arguments: { intent: 'memory.search', confidence: 0.8, reason: 'lookup', steps: [] }
              }
            }]
          }
        })
      };
    }
  });
  const format = { type: 'object', required: ['intent'] };
  const tools = [{ type: 'function', function: { name: 'submit_orient_plan', parameters: format } }];
  const result = await provider.complete({ input: 'find a memory', format, tools });

  assert.deepEqual(requestBody.format, format);
  assert.deepEqual(requestBody.tools, tools);
  assert.equal(result.toolCalls[0].name, 'submit_orient_plan');
  assert.equal(result.toolCalls[0].arguments.intent, 'memory.search');
});

test('OllamaProvider converts HTTP failures into provider errors', async () => {
  const provider = new OllamaProvider({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => ({})
    })
  });

  await assert.rejects(
    () => provider.complete({ input: 'test' }),
    error => error.code === 'MODEL_PROVIDER_REQUEST_FAILED'
  );
});


test('OllamaProvider preserves caller cancellation as a distinct outcome', async () => {
  const caller = new AbortController();
  let receivedSignal;

  const provider = new OllamaProvider({
    timeoutMs: 1000,
    fetchImpl: async (url, options) => {
      receivedSignal = options.signal;
      return new Promise((resolve, reject) => {
        const rejectAborted = () => reject(Object.assign(
          new Error('aborted'),
          { name: 'AbortError' }
        ));
        if (options.signal.aborted) {
          rejectAborted();
          return;
        }
        options.signal.addEventListener('abort', rejectAborted, { once: true });
      });
    }
  });

  const pending = provider.complete({ input: 'test', signal: caller.signal });
  caller.abort(new Error('user cancelled'));

  await assert.rejects(
    pending,
    error => error.code === 'MODEL_PROVIDER_CANCELLED'
  );
  assert.equal(receivedSignal.aborted, true);
});

test('OllamaProvider reports its own deadline as a timeout, not caller cancellation', async () => {
  const provider = new OllamaProvider({
    timeoutMs: 5,
    fetchImpl: async (url, options) => new Promise((resolve, reject) => {
      const rejectAborted = () => reject(Object.assign(
        new Error('aborted'),
        { name: 'AbortError' }
      ));
      if (options.signal.aborted) {
        rejectAborted();
        return;
      }
      options.signal.addEventListener('abort', rejectAborted, { once: true });
    })
  });

  await assert.rejects(
    () => provider.complete({ input: 'test' }),
    error => error.code === 'MODEL_PROVIDER_TIMEOUT'
  );
});

test('OllamaProvider refuses remote URLs so remote inference cannot masquerade as local', () => {
  for (const baseUrl of [
    'https://example.com',
    'http://192.168.1.20:11434',
    'http://localhost:11434',
    'http://localhost.:11434',
    'http://user:pass@127.0.0.1:11434',
    'http://2130706433:11434',
    'http://0177.0.0.1:11434',
    'http://0x7f000001:11434',
    'http://[::ffff:127.0.0.1]:11434',
    'http://127.0.0.1:11434?redirect=https://example.com',
    'file:///tmp/ollama'
  ]) {
    assert.throws(
      () => new OllamaProvider({ baseUrl, fetchImpl: async () => ({}) }),
      error => [
        'MODEL_PROVIDER_REMOTE_URL_DENIED',
        'MODEL_PROVIDER_INVALID_URL'
      ].includes(error.code),
      baseUrl
    );
  }
});

test('OllamaProvider accepts only literal loopback IPv4 and IPv6 endpoints', () => {
  for (const baseUrl of [
    'http://127.0.0.2:11434',
    'http://[::1]:11434'
  ]) {
    assert.doesNotThrow(
      () => new OllamaProvider({ baseUrl, fetchImpl: async () => ({}) }),
      baseUrl
    );
  }
});


function ndjsonResponse(chunks, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      }
    })
  };
}

async function collectStream(stream) {
  const chunks = [];
  for await (const item of stream) chunks.push(item);
  return chunks;
}

test('OllamaProvider streams ordered NDJSON deltas across split records and ends once', async () => {
  const payload = '{"message":{"content":"Hello "},"done":false}\n{"message":{"content":"world"},"done":false}\n{"done":true}\n';
  const provider = new OllamaProvider({
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(JSON.parse(options.body).stream, true);
      return ndjsonResponse([payload.slice(0, 13), payload.slice(13, 48), payload.slice(48)]);
    }
  });
  const items = await collectStream(provider.completeStream({ input: 'hello' }));
  assert.deepEqual(items, [
    { type: 'delta', text: 'Hello ' },
    { type: 'delta', text: 'world' },
    { type: 'done' }
  ]);
});

test('OllamaProvider cancels a stream with a stable cancellation code', async () => {
  const caller = new AbortController();
  let cancelled = false;
  const provider = new OllamaProvider({
    timeoutMs: 1000,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"message":{"content":"part"},"done":false}\n')); },
        cancel() { cancelled = true; }
      })
    })
  });
  const iterator = provider.completeStream({ signal: caller.signal });
  await iterator.next();
  caller.abort();
  await assert.rejects(() => iterator.next(), error => error.code === 'MODEL_PROVIDER_CANCELLED');
  assert.equal(cancelled, true);
});

test('OllamaProvider stream timeout, text limit, HTTP failure and empty response are explicit failures', async () => {
  const timeout = new OllamaProvider({
    timeoutMs: 5,
    fetchImpl: async (_url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })
  });
  await assert.rejects(async () => { for await (const _ of timeout.completeStream()) {} },
    error => error.code === 'MODEL_PROVIDER_TIMEOUT');

  const large = new OllamaProvider({
    fetchImpl: async () => ndjsonResponse(['{"message":{"content":"' + 'x'.repeat(12001) + '"},"done":false}\n'])
  });
  await assert.rejects(async () => { for await (const _ of large.completeStream()) {} },
    error => error.code === 'MODEL_PROVIDER_RESPONSE_TOO_LARGE');

  const failed = new OllamaProvider({ fetchImpl: async () => ndjsonResponse([], 503) });
  await assert.rejects(async () => { for await (const _ of failed.completeStream()) {} },
    error => error.code === 'MODEL_PROVIDER_REQUEST_FAILED');

  const empty = new OllamaProvider({ fetchImpl: async () => ndjsonResponse(['{"done":true}\n']) });
  await assert.rejects(async () => { for await (const _ of empty.completeStream()) {} },
    error => error.code === 'MODEL_PROVIDER_INVALID_RESPONSE');
});


test('Ollama complete and completeStream produce the same full text', async () => {
  const fullText = 'same answer';
  const completeProvider = new OllamaProvider({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ message: { content: fullText } })
    })
  });
  const streamingProvider = new OllamaProvider({
    fetchImpl: async () => ndjsonResponse([
      '{"message":{"content":"same "},"done":false}\n',
      '{"message":{"content":"answer"},"done":true}\n'
    ])
  });
  const complete = await completeProvider.complete({ input: 'same' });
  const deltas = [];
  for await (const item of streamingProvider.completeStream({ input: 'same' })) {
    if (item.type === 'delta') deltas.push(item.text);
  }
  assert.equal(deltas.join(''), complete.text);
});
