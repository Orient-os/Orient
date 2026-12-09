'use strict';

const net = require('node:net');
const RequestPolicy = require('../../core/model/provider-request-policy');

function validateLocalBaseUrl(value) {
  const rawUrl = String(value);
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw Object.assign(
      new TypeError('Ollama baseUrl must be a valid loopback URL'),
      { code: 'MODEL_PROVIDER_INVALID_URL' }
    );
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const authority = rawUrl.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i)?.[1] || '';
  const rawHostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const rawHostname = rawHostPort.startsWith('[')
    ? rawHostPort.slice(1, rawHostPort.indexOf(']'))
    : rawHostPort.split(':')[0];
  const ipVersion = net.isIP(rawHostname);
  // Do not accept URL-parser shorthand (integer, octal, or hex IPv4 forms):
  // only the exact host token supplied by the caller may establish locality.
  const isLoopback =
    (ipVersion === 4 && rawHostname === hostname && rawHostname.split('.')[0] === '127') ||
    (ipVersion === 6 && rawHostname.toLowerCase() === '::1' && hostname === '::1');

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !isLoopback ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw Object.assign(
      new Error('Ollama provider is local-only; remote or ambiguous base URLs are denied'),
      { code: 'MODEL_PROVIDER_REMOTE_URL_DENIED' }
    );
  }

  return url.toString().replace(/\/$/, '');
}

class OllamaProvider {
  constructor({
    id = 'ollama.local',
    baseUrl = 'http://127.0.0.1:11434',
    model = 'llama3.2:3b',
    timeoutMs = 60000,
    fetchImpl = globalThis.fetch
  } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('fetch is required');
    }

    this.id = id;
    this.baseUrl = validateLocalBaseUrl(baseUrl);
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.capabilities = ['text-generation', 'chat'];
    this.costClass = 'free';
    this.locality = 'local';
  }

  async complete(request = {}) {
    const controller = new AbortController();
    const callerSignal = request.signal;
    let timedOut = false;
    const abortFromCaller = () => controller.abort(callerSignal.reason);

    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
    } else if (typeof callerSignal?.addEventListener === 'function') {
      callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const requestBody = {
        model: request.model || this.model,
        messages: Array.isArray(request.messages)
          ? request.messages
          : [{ role: 'user', content: String(request.input || '') }],
        stream: false,
        options: request.options || undefined
      };
      if (request.format !== undefined) requestBody.format = request.format;
      if (Array.isArray(request.tools) && request.tools.length) requestBody.tools = request.tools;

      const response = await this.fetch(
        `${this.baseUrl}/api/chat`,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json'
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal
        }
      );

      if (!response.ok) {
        throw Object.assign(
          new Error(`Ollama request failed with HTTP ${response.status}`),
          { code: 'MODEL_PROVIDER_REQUEST_FAILED' }
        );
      }

      const payload = await response.json();
      const message = payload?.message;
      const text = typeof message?.content === 'string' ? message.content : '';
      const toolCalls = Array.isArray(message?.tool_calls)
        ? message.tool_calls.map(call => ({
            name: typeof call?.function?.name === 'string' ? call.function.name : '',
            arguments: call?.function?.arguments
          }))
        : [];

      if (!text && toolCalls.length === 0) {
        throw Object.assign(
          new Error('Ollama returned neither model content nor tool calls'),
          { code: 'MODEL_PROVIDER_INVALID_RESPONSE' }
        );
      }

      return {
        text,
        toolCalls,
        provider: this.id,
        model: request.model || this.model,
        usage: payload.usage || null
      };
    } catch (error) {
      if (callerSignal?.aborted) {
        throw Object.assign(
          new Error('Ollama request was cancelled by the caller'),
          { code: 'MODEL_PROVIDER_CANCELLED', cause: error }
        );
      }
      if (timedOut) {
        throw Object.assign(
          new Error('Ollama request timed out'),
          { code: 'MODEL_PROVIDER_TIMEOUT', cause: error }
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }

  async *completeStream(request = {}) {
    const controller = new AbortController();
    const callerSignal = request.signal;
    let timedOut = false;
    let reader = null;
    const abortFromCaller = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener?.('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const requestBody = {
        model: request.model || this.model,
        messages: Array.isArray(request.messages)
          ? request.messages
          : [{ role: 'user', content: String(request.input || '') }],
        stream: true,
        options: request.options || undefined
      };
      if (request.format !== undefined) requestBody.format = request.format;
      if (Array.isArray(request.tools) && request.tools.length) requestBody.tools = request.tools;

      const response = await this.fetch(this.baseUrl + '/api/chat', {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });

      if (!response?.ok) {
        throw Object.assign(new Error('Ollama request failed'), {
          code: 'MODEL_PROVIDER_REQUEST_FAILED'
        });
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        throw Object.assign(new Error('Ollama stream is invalid'), {
          code: 'MODEL_PROVIDER_INVALID_RESPONSE'
        });
      }

      reader = response.body.getReader();
      const cancelReader = () => { reader?.cancel().catch(() => {}); };
      controller.signal.addEventListener('abort', cancelReader, { once: true });
      const decoder = new TextDecoder();
      let pending = '';
      let totalChars = 0;
      let receivedText = false;
      let receivedDone = false;

      const processLine = function* (line) {
        if (!line.trim()) return;
        let payload;
        try { payload = JSON.parse(line); }
        catch { throw Object.assign(new Error('Ollama stream record is invalid'), {
          code: 'MODEL_PROVIDER_INVALID_RESPONSE'
        }); }
        const value = payload?.message?.content;
        if (value !== undefined && typeof value !== 'string') {
          throw Object.assign(new Error('Ollama stream content is invalid'), {
            code: 'MODEL_PROVIDER_INVALID_RESPONSE'
          });
        }
        if (typeof value === 'string' && value.length) {
          totalChars += value.length;
          if (totalChars > RequestPolicy.MAX_STREAM_CHARS) {
            throw Object.assign(new Error('Model stream exceeded its text limit'), {
              code: 'MODEL_PROVIDER_RESPONSE_TOO_LARGE'
            });
          }
          receivedText = true;
          yield { type: 'delta', text: value };
        }
        if (payload?.done === true) receivedDone = true;
      };

      while (true) {
        const item = await reader.read();
        if (item.done) break;
        pending += decoder.decode(item.value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          for (const event of processLine(line.replace(/\r$/, ''))) yield event;
        }
        if (receivedDone) break;
      }
      pending += decoder.decode();
      if (pending) {
        for (const event of processLine(pending.replace(/\r$/, ''))) yield event;
      }
      if (callerSignal?.aborted) {
        throw Object.assign(new Error('Ollama stream was cancelled'), { code: 'MODEL_PROVIDER_CANCELLED' });
      }
      if (timedOut) {
        throw Object.assign(new Error('Ollama stream timed out'), { code: 'MODEL_PROVIDER_TIMEOUT' });
      }
      if (!receivedDone || !receivedText) {
        throw Object.assign(new Error('Ollama stream ended without a complete response'), {
          code: 'MODEL_PROVIDER_INVALID_RESPONSE'
        });
      }
      yield { type: 'done' };
    } catch (error) {
      if (callerSignal?.aborted) {
        throw Object.assign(new Error('Ollama stream was cancelled'), {
          code: 'MODEL_PROVIDER_CANCELLED', cause: error
        });
      }
      if (timedOut) {
        throw Object.assign(new Error('Ollama stream timed out'), {
          code: 'MODEL_PROVIDER_TIMEOUT', cause: error
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (reader) {
        try { await reader.cancel(); } catch {}
        try { reader.releaseLock(); } catch {}
      }
      callerSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }
}

module.exports = OllamaProvider;
