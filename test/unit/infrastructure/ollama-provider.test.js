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
