'use strict';

const { types } = require('node:util');

const MAX_DEPTH = 16;
const MAX_NODES = 4096;
const MAX_BYTES = 1024 * 1024;
const MAX_ITEMS = 1000;
const MAX_TIMEOUT = 120000;
const NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const VERSION = /^[1-9][0-9]{0,5}$/;
const EFFECTS = new Set(['read_only', 'local_mutation', 'external_side_effect', 'mixed']);
const IDEMPOTENCY = new Set(['idempotent', 'keyed', 'reconcilable', 'non_idempotent', 'unknown']);
const RISKS = new Set(['low', 'medium', 'high', 'critical']);
const FIELDS = ['name', 'version', 'effects', 'idempotency', 'capabilities', 'risk',
  'input', 'output', 'limits', 'scope', 'cancellation', 'audit', 'verification'];

function invalid() {
  throw Object.assign(new TypeError('Invalid tool contract'), { code: 'TOOL_SPEC_INVALID' });
}

function positive(value, max) {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function name(value) {
  return typeof value === 'string' && value.length <= 64 && NAME.test(value);
}

function validVersion(value) {
  return typeof value === 'string' && VERSION.test(value);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The catalog accepts only bounded plain definition data at trusted startup.
function snapshot(value, depth = 0, budget = { nodes: 0, bytes: 0 }) {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH || types.isProxy(value)) invalid();
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value);
    if (budget.bytes > MAX_BYTES) invalid();
    return value;
  }
  if (typeof value === 'boolean' || value === null ||
      (typeof value === 'number' && Number.isSafeInteger(value))) return value;
  if (typeof value !== 'object' || !value) invalid();

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_ITEMS ||
        Reflect.ownKeys(value).length !== value.length + 1) invalid();
    const copy = [];
    for (let i = 0; i < value.length; i++) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d?.enumerable || !Object.hasOwn(d, 'value')) invalid();
      copy.push(snapshot(d.value, depth + 1, budget));
    }
    return Object.freeze(copy);
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || key.length > 128 ||
        ['__proto__', 'constructor', 'prototype'].includes(key)) invalid();
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) invalid();
    budget.bytes += Buffer.byteLength(key);
    if (budget.bytes > MAX_BYTES) invalid();
    copy[key] = snapshot(d.value, depth + 1, budget);
  }
  return Object.freeze(copy);
}

function exact(value, required, optional = []) {
  if (!object(value)) invalid();
  const keys = Object.keys(value);
  if (required.some(key => !Object.hasOwn(value, key)) ||
      keys.some(key => !required.includes(key) && !optional.includes(key))) invalid();
}

function uniqueStrings(values, predicate) {
  return Array.isArray(values) && values.every(predicate) && new Set(values).size === values.length;
}

// Validate the declaration, not live tool inputs/outputs. Runtime enforcement
// and resource routing belong to later reviewed slices.
function validateSchema(schema, limits, bytes, depth = 1) {
  if (!object(schema) || depth > limits.maxDepth) invalid();
  switch (schema.type) {
    case 'object': {
      exact(schema, ['type', 'properties', 'required', 'additionalProperties']);
      const props = schema.properties;
      if (!object(props) || schema.additionalProperties !== false ||
          Object.keys(props).length > limits.maxItems ||
          !uniqueStrings(schema.required, key => typeof key === 'string' && Object.hasOwn(props, key))) invalid();
      for (const child of Object.values(props)) validateSchema(child, limits, bytes, depth + 1);
      break;
    }
    case 'array':
      exact(schema, ['type', 'items', 'maxItems'], ['minItems']);
      if (!positive(schema.maxItems, limits.maxItems) ||
          (Object.hasOwn(schema, 'minItems') &&
            (!Number.isSafeInteger(schema.minItems) || schema.minItems < 0 || schema.minItems > schema.maxItems))) invalid();
      validateSchema(schema.items, limits, bytes, depth + 1);
      break;
    case 'string':
      exact(schema, ['type', 'maxLength'], ['minLength', 'format']);
      if (!positive(schema.maxLength, bytes) ||
          (Object.hasOwn(schema, 'minLength') &&
            (!Number.isSafeInteger(schema.minLength) || schema.minLength < 0 || schema.minLength > schema.maxLength)) ||
          (Object.hasOwn(schema, 'format') &&
            (schema.format !== 'sha256-hex' || schema.maxLength !== 64 || schema.minLength !== 64))) invalid();
      break;
    case 'integer':
      exact(schema, ['type', 'minimum', 'maximum']);
      if (!Number.isSafeInteger(schema.minimum) || !Number.isSafeInteger(schema.maximum) || schema.minimum > schema.maximum) invalid();
      break;
    case 'boolean':
      exact(schema, ['type']);
      break;
    default: invalid();
  }
}

function defineToolSpec(definition) {
  const spec = snapshot(definition);
  exact(spec, FIELDS);
  if (!name(spec.name) || !validVersion(spec.version) || !EFFECTS.has(spec.effects) ||
      !IDEMPOTENCY.has(spec.idempotency) || !RISKS.has(spec.risk) ||
      !uniqueStrings(spec.capabilities, name) || !spec.capabilities.length) invalid();
  exact(spec.limits, ['maxInputBytes', 'maxOutputBytes', 'maxDepth', 'maxItems', 'timeoutMs']);
  const limits = spec.limits;
  if (!positive(limits.maxInputBytes, MAX_BYTES) || !positive(limits.maxOutputBytes, MAX_BYTES) ||
      !positive(limits.maxDepth, MAX_DEPTH) || !positive(limits.maxItems, MAX_ITEMS) || !positive(limits.timeoutMs, MAX_TIMEOUT)) invalid();
  validateSchema(spec.input, limits, limits.maxInputBytes);
  validateSchema(spec.output, limits, limits.maxOutputBytes);
  exact(spec.scope, ['resource', 'access']);
  if (!['workspace', 'memory', 'none'].includes(spec.scope.resource) ||
      !['read', 'write', 'none'].includes(spec.scope.access) ||
      ((spec.scope.resource === 'none') !== (spec.scope.access === 'none')) ||
      (spec.effects === 'read_only' && spec.scope.access === 'write')) invalid();
  exact(spec.cancellation, ['beforeExecute', 'midExecute']);
  if (spec.cancellation.beforeExecute !== true || typeof spec.cancellation.midExecute !== 'boolean') invalid();
  exact(spec.audit, ['matchMetadata']);
  if (spec.audit.matchMetadata !== 'optional') invalid();
  exact(spec.verification, ['kind']);
  if (!['none', 'receipt'].includes(spec.verification.kind) ||
      (spec.idempotency === 'reconcilable' && spec.verification.kind !== 'receipt')) invalid();
  return spec;
}

function dataProperty(value, key) {
  if (!value || types.isProxy(value)) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function validateBinding(spec, tool, capabilities) {
  for (const key of ['name', 'effects', 'idempotency', 'risk']) {
    if (dataProperty(tool, key) !== spec[key]) invalid();
  }
  const bound = snapshot(dataProperty(tool, 'capabilities'));
  if (!uniqueStrings(bound, name) || bound.length !== spec.capabilities.length ||
      spec.capabilities.some(capability => !bound.includes(capability) || !capabilities.has(capability))) invalid();
  if (typeof dataProperty(tool, 'execute') !== 'function') invalid();
  if (spec.idempotency === 'reconcilable' && typeof dataProperty(tool, 'reconcile') !== 'function') invalid();
  // Later slices must define, review and enforce mid-execution cancellation and
  // verification hooks. A declaration must not imply unsupported guarantees.
  if (spec.cancellation.midExecute && dataProperty(tool, 'supportsCancellation') !== true) invalid();
  if (spec.verification.kind === 'receipt' && typeof dataProperty(tool, 'verifyOutcome') !== 'function') invalid();
}

function createToolSpecCatalog(entries, capabilities) {
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_ITEMS ||
      !capabilities || typeof capabilities.has !== 'function') invalid();
  const active = new Map();
  for (const entry of entries) {
    const spec = defineToolSpec(dataProperty(entry, 'spec'));
    if (active.has(spec.name)) invalid();
    validateBinding(spec, dataProperty(entry, 'tool'), capabilities);
    active.set(spec.name, spec);
  }
  // Publish only a metadata snapshot after all entries pass. No handlers or
  // capability mutation methods escape; no production registry uses it yet.
  const specs = Object.freeze([...active.values()]);
  return Object.freeze({
    get(toolName, version) {
      if (!name(toolName) || !validVersion(version)) return null;
      const spec = active.get(toolName);
      return spec?.version === version ? spec : null;
    },
    list() { return specs; }
  });
}

module.exports = { defineToolSpec, createToolSpecCatalog };
