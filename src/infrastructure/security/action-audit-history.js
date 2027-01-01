'use strict';

// Historical identities are trusted startup metadata, not active contracts.
// There are deliberately no tool handlers, execution, grants or writer here.
const NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const VERSION = /^[1-9][0-9]{0,5}$/;
const ACTION_TYPES = new Set(['action.started', 'action.succeeded', 'action.failed', 'action.denied']);

const validName = value => typeof value === 'string' && value.length <= 64 && NAME.test(value);
const validVersion = value => typeof value === 'string' && VERSION.test(value);
const identityKey = (name, version) => name + ':' + version;

function invalidCatalog() {
  return Object.assign(new Error('Invalid historical audit identities'), { code: 'ACTION_AUDIT_HISTORY_INVALID' });
}

function createHistoricalAuditReader(identities) {
  if (!Array.isArray(identities) || identities.length > 1000) throw invalidCatalog();
  const known = new Set();
  for (const identity of identities) {
    if (!identity || Object.getPrototypeOf(identity) !== Object.prototype ||
        Reflect.ownKeys(identity).length !== 2) throw invalidCatalog();
    const name = Object.getOwnPropertyDescriptor(identity, 'name');
    const version = Object.getOwnPropertyDescriptor(identity, 'version');
    if (!validName(name?.value) || !validVersion(version?.value)) throw invalidCatalog();
    const key = identityKey(name.value, version.value);
    if (known.has(key)) throw invalidCatalog();
    known.add(key);
  }
  return Object.freeze({
    inspect(data, legacy) {
      // This numeric row format is independent of the string tool spec version.
      // Only this closed format is understood; future formats need their own reader.
      if (data.formatVersion !== 1) return { reason: 'ROW_FORMAT_UNSUPPORTED' };
      if (!ACTION_TYPES.has(data.type) || !validName(data.specName) ||
          data.specName !== legacy.tool || !validVersion(data.specVersion) ||
          (Object.hasOwn(data, 'specMatched') && typeof data.specMatched !== 'boolean') ||
          (data.type === 'action.succeeded' && data.specMatched === false)) return { reason: 'INVALID_RECORD' };
      const expected = {
        ...legacy, formatVersion: 1, specName: data.specName, specVersion: data.specVersion,
        ...(Object.hasOwn(data, 'specMatched') ? { specMatched: data.specMatched } : {})
      };
      // Reject extra/missing/reordered fields. Do not sanitize a historical row.
      if (JSON.stringify(data) !== JSON.stringify(expected)) return { reason: 'INVALID_RECORD' };
      return { known: known.has(identityKey(data.specName, data.specVersion)) };
    }
  });
}

module.exports = { createHistoricalAuditReader };
