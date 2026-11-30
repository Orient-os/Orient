'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const FIELDS = ['endpoint', 'grantedAt', 'providerId', 'revokedAt'];

function validTime(value) {
  if (typeof value !== 'string') return false;
  const match = ISO.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, y, m, d, h, min, s] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, h, min, s));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d && date.getUTCHours() === h &&
    date.getUTCMinutes() === min && date.getUTCSeconds() === s;
}

function validRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const keys = Object.keys(record).sort();
  if (keys.length !== 4 || !FIELDS.every((field, index) => keys[index] === field)) return false;
  let endpointValid = false;
  try {
    const url = new URL(record.endpoint);
    endpointValid = typeof record.endpoint === 'string' &&
      ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.origin === record.endpoint;
  } catch {}
  return typeof record.providerId === 'string' && !!record.providerId.trim() &&
    endpointValid && validTime(record.grantedAt) &&
    (record.revokedAt === null || validTime(record.revokedAt));
}

function failure(code) {
  return Object.assign(new Error('Provider consent storage operation failed'), { code });
}

class ProviderConsentRepository {
  constructor(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('Provider consent file path is required');
    this.filePath = path.resolve(filePath);
    this.directory = path.dirname(this.filePath);
  }

  validate(records) {
    if (!Array.isArray(records)) throw failure('MODEL_PROVIDER_CONSENT_STORAGE_INVALID');
    const ids = new Set();
    for (const record of records) {
      if (!validRecord(record) || ids.has(record.providerId)) throw failure('MODEL_PROVIDER_CONSENT_STORAGE_INVALID');
      ids.add(record.providerId);
    }
    return records;
  }

  read() {
    let raw;
    try { raw = fs.readFileSync(this.filePath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw failure('MODEL_PROVIDER_CONSENT_READ_FAILED');
    }
    let records;
    try { records = JSON.parse(raw); }
    catch { throw failure('MODEL_PROVIDER_CONSENT_STORAGE_INVALID'); }
    return this.validate(records).map(record => ({ ...record }));
  }

  write(records) {
    this.validate(records);
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + crypto.randomUUID();
    let fd;
    let created = false;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(this.directory, 0o700); } catch {}
      fd = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, JSON.stringify(records, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, this.filePath);
      try { fs.chmodSync(this.filePath, 0o600); } catch {}
      let dirFd;
      try {
        dirFd = fs.openSync(this.directory, 'r');
        fs.fsyncSync(dirFd);
      } catch (error) {
        if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
      } finally {
        if (dirFd !== undefined) fs.closeSync(dirFd);
      }
    } catch {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (created) { try { fs.unlinkSync(temporary); } catch {} }
      throw failure('MODEL_PROVIDER_CONSENT_WRITE_FAILED');
    }
  }
}

ProviderConsentRepository.validRecord = validRecord;
module.exports = ProviderConsentRepository;
