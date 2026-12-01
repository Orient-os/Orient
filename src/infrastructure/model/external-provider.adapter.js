'use strict';

const RequestPolicy = require('../../core/model/provider-request-policy');

function failure(code) {
  const messages = {
    MODEL_PROVIDER_CREDENTIAL_MISSING: 'External model provider credential is unavailable',
    MODEL_PROVIDER_REQUEST_INVALID: 'External model provider request is invalid',
    MODEL_PROVIDER_MODEL_INVALID: 'External model provider model is invalid',
    MODEL_PROVIDER_REQUEST_TOO_LARGE: 'External model provider request is too large',
    MODEL_PROVIDER_TIMEOUT: 'External model provider request timed out',
    MODEL_PROVIDER_ABORTED: 'External model provider request was aborted',
    MODEL_PROVIDER_RESPONSE_INVALID: 'External model provider response is invalid',
    MODEL_PROVIDER_RESPONSE_TOO_LARGE: 'External model provider response is too large',
    MODEL_PROVIDER_UPSTREAM_FAILED: 'External model provider request failed'
  };
  return Object.assign(new Error(messages[code] || messages.MODEL_PROVIDER_UPSTREAM_FAILED), {
    code: messages[code] ? code : 'MODEL_PROVIDER_UPSTREAM_FAILED'
  });
}

async function readBoundedResponse(response, maxBytes) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw failure('MODEL_PROVIDER_RESPONSE_TOO_LARGE');
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    throw failure('MODEL_PROVIDER_RESPONSE_INVALID');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw failure('MODEL_PROVIDER_RESPONSE_TOO_LARGE');
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

class ExternalProviderAdapter {
  constructor({
    provider,
    credentialVault,
    modelStore = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = RequestPolicy.DEFAULT_TIMEOUT_MS,
    maxResponseBytes = RequestPolicy.MAX_RESPONSE_BYTES
  } = {}) {
    if (!provider || typeof provider.id !== 'string' ||
        typeof provider.endpoint !== 'string' || typeof provider.defaultModel !== 'string') {
      throw new TypeError('A catalog provider is required');
    }
    if (!credentialVault || typeof credentialVault.getSecret !== 'function' ||
        typeof credentialVault.hasSecret !== 'function') {
      throw new TypeError('A credential vault is required');
    }
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 ||
        !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) {
      throw new TypeError('Provider limits must be positive integers');
    }

    this.id = provider.id;
    this.endpoint = provider.endpoint;
    this.defaultModel = provider.defaultModel;
    this.capabilities = Object.freeze(['text-generation', 'chat']);
    this.costClass = 'paid';
    this.locality = 'remote';
    if (modelStore !== null && typeof modelStore.read !== 'function') {
      throw new TypeError('Provider model store must expose read');
    }
    this.credentialVault = credentialVault;
    this.modelStore = modelStore;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    Object.preventExtensions(this);
  }

  available() {
    try {
      return this.credentialVault.closed === false &&
        this.credentialVault.hasSecret(this.id) === true;
    } catch {
      return false;
    }
  }

  async complete(request = {}) {
    let credential;
    try {
      if (this.credentialVault.closed !== false ||
          this.credentialVault.hasSecret(this.id) !== true) {
        throw failure('MODEL_PROVIDER_CREDENTIAL_MISSING');
      }
      credential = this.credentialVault.getSecret(this.id);
    } catch {
      throw failure('MODEL_PROVIDER_CREDENTIAL_MISSING');
    }

    let prepared;
    try {
      let selectedModel = this.defaultModel;
      if (this.modelStore) {
        try {
          const saved = this.modelStore.read()?.[this.id];
          if (RequestPolicy.isSafeModel(saved)) selectedModel = saved;
        } catch {}
      }
      prepared = RequestPolicy.prepareRequest({
        id: this.id,
        endpoint: this.endpoint,
        defaultModel: this.defaultModel
      }, { ...request, model: selectedModel });
    } catch (error) {
      const code = [
        'MODEL_PROVIDER_REQUEST_INVALID',
        'MODEL_PROVIDER_MODEL_INVALID',
        'MODEL_PROVIDER_REQUEST_TOO_LARGE'
      ].includes(error?.code) ? error.code : 'MODEL_PROVIDER_REQUEST_INVALID';
      throw failure(code);
    }

    const controller = new AbortController();
    const callerSignal = request.signal;
    let timedOut = false;
    const abortFromCaller = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener?.('abort', abortFromCaller, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(prepared.url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: 'Bearer ' + credential,
          'content-type': 'application/json',
          accept: 'application/json'
        },
        body: prepared.serialized,
        signal: controller.signal
      });

      if (!response || response.status < 200 || response.status >= 300) {
        throw failure('MODEL_PROVIDER_UPSTREAM_FAILED');
      }

      const raw = await readBoundedResponse(response, this.maxResponseBytes);
      let payload;
      try { payload = JSON.parse(raw); }
      catch { throw failure('MODEL_PROVIDER_RESPONSE_INVALID'); }

      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) {
        throw failure('MODEL_PROVIDER_RESPONSE_INVALID');
      }

      return {
        text,
        provider: this.id,
        model: prepared.body.model
      };
    } catch (error) {
      if (error?.code && [
        'MODEL_PROVIDER_RESPONSE_TOO_LARGE',
        'MODEL_PROVIDER_RESPONSE_INVALID',
        'MODEL_PROVIDER_UPSTREAM_FAILED'
      ].includes(error.code)) {
        throw failure(error.code);
      }
      if (timedOut) throw failure('MODEL_PROVIDER_TIMEOUT');
      if (callerSignal?.aborted) throw failure('MODEL_PROVIDER_ABORTED');
      throw failure('MODEL_PROVIDER_UPSTREAM_FAILED');
    } finally {
      credential = null;
      clearTimeout(timer);
      callerSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }

  async *completeStream(request = {}) {
    let credential;
    try {
      if (this.credentialVault.closed !== false ||
          this.credentialVault.hasSecret(this.id) !== true) {
        throw failure('MODEL_PROVIDER_CREDENTIAL_MISSING');
      }
      credential = this.credentialVault.getSecret(this.id);
    } catch {
      throw failure('MODEL_PROVIDER_CREDENTIAL_MISSING');
    }

    let prepared;
    try {
      let selectedModel = this.defaultModel;
      if (this.modelStore) {
        try {
          const saved = this.modelStore.read()?.[this.id];
          if (RequestPolicy.isSafeModel(saved)) selectedModel = saved;
        } catch {}
      }
      const base = RequestPolicy.prepareRequest({
        id: this.id, endpoint: this.endpoint, defaultModel: this.defaultModel
      }, { ...request, model: selectedModel });
      const body = { ...base.body, stream: true };
      const serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized, 'utf8') > RequestPolicy.MAX_REQUEST_BYTES) {
        throw failure('MODEL_PROVIDER_REQUEST_TOO_LARGE');
      }
      prepared = { url: base.url, body, serialized };
    } catch (error) {
      credential = null;
      const code = [
        'MODEL_PROVIDER_REQUEST_INVALID',
        'MODEL_PROVIDER_MODEL_INVALID',
        'MODEL_PROVIDER_REQUEST_TOO_LARGE'
      ].includes(error?.code) ? error.code : 'MODEL_PROVIDER_REQUEST_INVALID';
      throw failure(code);
    }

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
      const response = await this.fetchImpl(prepared.url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: 'Bearer ' + credential,
          'content-type': 'application/json',
          accept: 'text/event-stream'
        },
        body: prepared.serialized,
        signal: controller.signal
      });
      if (!response || response.status < 200 || response.status >= 300) {
        throw failure('MODEL_PROVIDER_UPSTREAM_FAILED');
      }
      const declaredLength = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > this.maxResponseBytes) {
        throw failure('MODEL_PROVIDER_RESPONSE_TOO_LARGE');
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        throw failure('MODEL_PROVIDER_RESPONSE_INVALID');
      }

      reader = response.body.getReader();
      const cancelReader = () => { reader?.cancel().catch(() => {}); };
      controller.signal.addEventListener('abort', cancelReader, { once: true });
      const decoder = new TextDecoder();
      let pending = '';
      let totalBytes = 0;
      let totalChars = 0;
      let receivedText = false;
      let receivedDone = false;

      const processLine = function* (line) {
        const value = line.replace(/\r$/, '');
        if (!value || value.startsWith(':') || !value.startsWith('data:')) return;
        const data = value.slice(5).trimStart();
        if (data === '[DONE]') {
          receivedDone = true;
          return;
        }
        let payload;
        try { payload = JSON.parse(data); }
        catch { throw failure('MODEL_PROVIDER_RESPONSE_INVALID'); }
        const delta = payload?.choices?.[0]?.delta?.content;
        if (delta !== undefined && delta !== null && typeof delta !== 'string') {
          throw failure('MODEL_PROVIDER_RESPONSE_INVALID');
        }
        if (typeof delta === 'string' && delta.length) {
          totalChars += delta.length;
          if (totalChars > RequestPolicy.MAX_STREAM_CHARS) throw failure('MODEL_PROVIDER_RESPONSE_TOO_LARGE');
          receivedText = true;
          yield { type: 'delta', text: delta };
        }
      };

      while (true) {
        const item = await reader.read();
        if (item.done) break;
        const bytes = Buffer.from(item.value);
        totalBytes += bytes.byteLength;
        if (totalBytes > this.maxResponseBytes) {
          throw failure('MODEL_PROVIDER_RESPONSE_TOO_LARGE');
        }
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          for (const event of processLine(line)) yield event;
        }
        if (receivedDone) break;
      }
      pending += decoder.decode();
      if (!receivedDone && pending) {
        for (const event of processLine(pending)) yield event;
      }
      if (callerSignal?.aborted) throw failure('MODEL_PROVIDER_ABORTED');
      if (timedOut) throw failure('MODEL_PROVIDER_TIMEOUT');
      if (!receivedDone || !receivedText) throw failure('MODEL_PROVIDER_RESPONSE_INVALID');
      yield { type: 'done' };
    } catch (error) {
      if (error?.code && [
        'MODEL_PROVIDER_RESPONSE_TOO_LARGE',
        'MODEL_PROVIDER_RESPONSE_INVALID',
        'MODEL_PROVIDER_UPSTREAM_FAILED',
        'MODEL_PROVIDER_REQUEST_TOO_LARGE'
      ].includes(error.code)) throw failure(error.code);
      if (timedOut) throw failure('MODEL_PROVIDER_TIMEOUT');
      if (callerSignal?.aborted) throw failure('MODEL_PROVIDER_ABORTED');
      throw failure('MODEL_PROVIDER_UPSTREAM_FAILED');
    } finally {
      credential = null;
      clearTimeout(timer);
      if (reader) {
        try { await reader.cancel(); } catch {}
        try { reader.releaseLock(); } catch {}
      }
      callerSignal?.removeEventListener?.('abort', abortFromCaller);
    }
  }
}

module.exports = ExternalProviderAdapter;
