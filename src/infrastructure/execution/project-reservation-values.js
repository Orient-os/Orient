'use strict';

const { isDeepStrictEqual, types } = require('node:util');
const { uniqueKeys } = require('./project-evidence-documents');

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function requireStorage(condition) {
  if (!condition) throw new Error('Reservation unavailable');
}

// Accept plain JSON data only. Never invoke result getters, toJSON or error serializers.
function validate(value, seen, depth) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') return requireStorage(value.isWellFormed() && !value.includes('\0'));
  if (typeof value === 'number') {
    return requireStorage(Number.isFinite(value) && !Object.is(value, -0) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)));
  }
  requireStorage(typeof value === 'object' && !types.isProxy(value) && depth < 64 && !seen.has(value));
  seen.add(value);
  const array = Array.isArray(value);
  requireStorage(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
  const keys = Reflect.ownKeys(value);
  if (array) requireStorage(keys.length === value.length + 1);
  for (const key of keys) {
    if (array && key === 'length') continue;
    requireStorage(typeof key === 'string' && (!array || /^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length));
    validate(key, seen, depth);
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireStorage(field.enumerable && Object.hasOwn(field, 'value'));
    validate(field.value, seen, depth + 1);
  }
  seen.delete(value);
}

function encode(row) {
  requireStorage(object(row));
  validate(row, new Set(), 0);
  const text = JSON.stringify(row);
  requireStorage(Buffer.byteLength(text) <= 1024 * 1024 && isDeepStrictEqual(row, JSON.parse(text)));
  return text;
}

// jsonb expands small exponents in its text representation.
function numericToken(value, postgres) {
  const token = String(value);
  if (!postgres || !token.includes('e-')) return token;
  const [digits, exponent] = token.split('e-');
  return (value < 0 ? '-' : '') + '0.' + '0'.repeat(Number(exponent) - 1) + digits.replace(/[-.]/g, '');
}

function parseRecord(text, postgres = false) {
  requireStorage(typeof text === 'string');
  const data = JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number') {
      requireStorage(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
        context?.source === numericToken(value, postgres));
    }
    return value;
  });
  requireStorage(object(data) && uniqueKeys(text));
  return data;
}

module.exports = { object, requireStorage, encode, parseRecord };
