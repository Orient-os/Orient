'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const RequestPolicy = require('../../../core/model/provider-request-policy');

function fixedFailure(code) {
  const messages = {
    MODEL_PROVIDER_VAULT_UNAVAILABLE: 'إعدادات مزود النماذج غير متاحة حالياً.',
    MODEL_PROVIDER_UNKNOWN: 'المزود المطلوب غير معروف.',
    MODEL_PROVIDER_REQUEST_INVALID: 'بيانات الطلب غير صالحة.',
    MODEL_PROVIDER_KEY_INVALID: 'المفتاح غير صالح.',
    MODEL_PROVIDER_MODEL_INVALID: 'اسم الموديل غير صالح.',
    MODEL_PROVIDER_STORAGE_FAILED: 'تعذر حفظ إعدادات الموديل.',
    MODEL_PROVIDER_CONSENT_FAILED: 'تعذر تحديث الموافقة.',
    MODEL_PROVIDER_METHOD_NOT_ALLOWED: 'طريقة الطلب غير مسموحة.'
  };
  return { ok: false, code, message: messages[code] || 'تعذر تنفيذ الطلب.' };
}

function validModel(value) {
  return RequestPolicy.isSafeModel(value);
}

class ProviderModelStore {
  constructor({ filePath, catalog }) {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('Model file path is required');
    this.filePath = path.resolve(filePath);
    this.directory = path.dirname(this.filePath);
    this.defaults = Object.fromEntries(catalog.map(provider => [provider.id, provider.defaultModel]));
    this.allowedIds = new Set(catalog.map(provider => provider.id));
  }

  ensureDirectory() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const directoryStat = fs.lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error('MODEL_PROVIDER_STORAGE_FAILED');
    }
    fs.chmodSync(this.directory, 0o700);
  }

  read() {
    const models = { ...this.defaults };
    try {
      this.ensureDirectory();
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(this.filePath, flags);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 8192) return models;
        fs.fchmodSync(fd, 0o600);
        const raw = fs.readFileSync(fd, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return models;
        const keys = Object.keys(parsed);
        if (keys.some(key => !this.allowedIds.has(key))) return models;
        for (const key of keys) {
          if (validModel(parsed[key])) models[key] = parsed[key];
        }
        return models;
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error.code === 'ENOENT') return models;
      return models;
    }
  }

  write(providerId, model) {
    if (!this.allowedIds.has(providerId) || !validModel(model)) {
      throw Object.assign(new Error('MODEL_PROVIDER_MODEL_INVALID'), { code: 'MODEL_PROVIDER_MODEL_INVALID' });
    }
    this.ensureDirectory();
    const models = this.read();
    models[providerId] = model;
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + crypto.randomUUID();
    let fd;
    let created = false;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, JSON.stringify(models, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, this.filePath);
      fs.chmodSync(this.filePath, 0o600);
      const dirFd = fs.openSync(this.directory, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (created) { try { fs.unlinkSync(temporary); } catch {} }
      throw Object.assign(new Error('MODEL_PROVIDER_STORAGE_FAILED'), { code: 'MODEL_PROVIDER_STORAGE_FAILED' });
    }
  }
}

function createProviderRoutes({ catalog, consentPolicy, credentialVault, modelRouter, modelFilePath, modelStore = null } = {}) {
  if (!catalog || typeof catalog.list !== 'function' || typeof catalog.get !== 'function') {
    throw new TypeError('Provider catalog is required');
  }
  if (!consentPolicy || typeof consentPolicy.authorize !== 'function' ||
      typeof consentPolicy.grant !== 'function' || typeof consentPolicy.revoke !== 'function') {
    throw new TypeError('Provider consent policy is required');
  }
  if (!credentialVault || typeof credentialVault.hasSecret !== 'function' ||
      typeof credentialVault.setSecret !== 'function' || typeof credentialVault.deleteSecret !== 'function') {
    throw new TypeError('Credential vault is required');
  }
  if (!modelRouter || typeof modelRouter.list !== 'function') throw new TypeError('Model router is required');

  const entries = catalog.list();
  const store = modelStore || new ProviderModelStore({ filePath: modelFilePath, catalog: entries });
  if (!store || typeof store.read !== 'function' || typeof store.write !== 'function') {
    throw new TypeError('Provider model store is required');
  }

  async function readJson(req, helpers) {
    if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
      return { error: 415, payload: { ok: false, code: 'JSON_REQUIRED', message: 'يلزم إرسال البيانات بصيغة JSON.' } };
    }
    let raw;
    try { raw = await helpers.readBody(req, 8192); }
    catch (error) {
      if (error?.code === 'REQUEST_TOO_LARGE') {
        return { error: 413, payload: { ok: false, code: 'REQUEST_TOO_LARGE', message: 'حجم الطلب أكبر من المسموح.' } };
      }
      return { error: 400, payload: { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' } };
    }
    try {
      const value = JSON.parse(raw || '{}');
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return { value };
    } catch {
      return { error: 400, payload: { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' } };
    }
  }

  function vaultReady() {
    try { return credentialVault.closed === false; }
    catch { return false; }
  }

  async function handle(req, res, helpers) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname !== '/owner/providers' && !pathname.startsWith('/owner/providers/')) return false;

    if (!vaultReady()) {
      helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_VAULT_UNAVAILABLE'));
      return true;
    }

    if (req.method === 'GET' && pathname === '/owner/providers') {
      try {
        const models = store.read();
        const providers = entries.map(provider => ({
          providerId: provider.id,
          origin: new URL(provider.endpoint).origin,
          model: models[provider.id] || provider.defaultModel,
          hasKey: credentialVault.hasSecret(provider.id) === true,
          consentGranted: consentPolicy.authorize(provider) === true
        }));
        helpers.sendJson(res, 200, { ok: true, providers });
      } catch {
        helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_VAULT_UNAVAILABLE'));
      }
      return true;
    }

    const match = pathname.match(/^\/owner\/providers\/([A-Za-z0-9._-]{1,64})\/(key|consent|model)$/);
    if (!match) {
      helpers.sendJson(res, 404, fixedFailure('MODEL_PROVIDER_UNKNOWN'));
      return true;
    }

    const providerId = match[1];
    const action = match[2];
    const provider = catalog.get(providerId);
    if (!provider) {
      helpers.sendJson(res, 404, fixedFailure('MODEL_PROVIDER_UNKNOWN'));
      return true;
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (helpers.isSameOrigin(req) !== true || helpers.verifyCsrf() !== true) {
        helpers.sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
        return true;
      }
    }

    if (action === 'key' && req.method === 'PUT') {
      const parsed = await readJson(req, helpers);
      if (parsed.error) {
        helpers.sendJson(res, parsed.error, parsed.payload);
        return true;
      }
      const keys = Object.keys(parsed.value);
      if (keys.length !== 1 || keys[0] !== 'key' ||
          typeof parsed.value.key !== 'string' || parsed.value.key.length < 1 ||
          parsed.value.key.length > 4096 || /\s|[\u0000-\u001f\u007f]/u.test(parsed.value.key)) {
        helpers.sendJson(res, 400, fixedFailure('MODEL_PROVIDER_KEY_INVALID'));
        return true;
      }
      try {
        credentialVault.setSecret(providerId, parsed.value.key);
        helpers.sendJson(res, 200, { ok: true, providerId, hasKey: true });
      } catch (error) {
        if (error?.code === 'CREDENTIAL_VAULT_CLOSED') {
          helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_VAULT_UNAVAILABLE'));
        } else {
          helpers.sendJson(res, 400, fixedFailure('MODEL_PROVIDER_KEY_INVALID'));
        }
      }
      return true;
    }

    if (action === 'key' && req.method === 'DELETE') {
      try {
        credentialVault.deleteSecret(providerId);
        helpers.sendJson(res, 200, { ok: true, providerId, hasKey: false });
      } catch {
        helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_VAULT_UNAVAILABLE'));
      }
      return true;
    }

    if (action === 'consent' && req.method === 'PUT') {
      const parsed = await readJson(req, helpers);
      if (parsed.error) {
        helpers.sendJson(res, parsed.error, parsed.payload);
        return true;
      }
      if (Object.keys(parsed.value).length !== 0) {
        helpers.sendJson(res, 400, fixedFailure('MODEL_PROVIDER_REQUEST_INVALID'));
        return true;
      }
      try {
        consentPolicy.grant(provider);
        helpers.sendJson(res, 200, { ok: true, providerId, consentGranted: true });
      } catch {
        helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_CONSENT_FAILED'));
      }
      return true;
    }

    if (action === 'consent' && req.method === 'DELETE') {
      try {
        consentPolicy.revoke(provider);
        helpers.sendJson(res, 200, { ok: true, providerId, consentGranted: false });
      } catch {
        helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_CONSENT_FAILED'));
      }
      return true;
    }

    if (action === 'model' && req.method === 'PUT') {
      const parsed = await readJson(req, helpers);
      if (parsed.error) {
        helpers.sendJson(res, parsed.error, parsed.payload);
        return true;
      }
      const keys = Object.keys(parsed.value);
      if (keys.length !== 1 || keys[0] !== 'model' || !validModel(parsed.value.model)) {
        helpers.sendJson(res, 400, fixedFailure('MODEL_PROVIDER_MODEL_INVALID'));
        return true;
      }
      try {
        store.write(providerId, parsed.value.model);
        helpers.sendJson(res, 200, { ok: true, providerId, model: parsed.value.model });
      } catch {
        helpers.sendJson(res, 503, fixedFailure('MODEL_PROVIDER_STORAGE_FAILED'));
      }
      return true;
    }

    helpers.sendJson(res, 405, fixedFailure('MODEL_PROVIDER_METHOD_NOT_ALLOWED'));
    return true;
  }

  return Object.freeze({ handle, modelStore: store });
}

createProviderRoutes.ProviderModelStore = ProviderModelStore;
module.exports = createProviderRoutes;
