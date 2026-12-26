'use strict';
const { randomUUID } = require('node:crypto');
const { validId, invariant } = require('../conversations/conversation-aggregate');

const day = require('./personal-day');
const { searchFiles } = require('./personal-search');

const MAX_FILES = 80;
const MAX_BYTES = 512 * 1024;
const fields = (o, names) =>
  o &&
  typeof o === 'object' &&
  !Array.isArray(o) &&
  Object.keys(o).length === names.length &&
  names.every((k) => Object.hasOwn(o, k));
const validText = (s, n) =>
  typeof s === 'string' &&
  s.isWellFormed() &&
  s.length <= n &&
  s.trim().length > 0 &&
  !/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f]/u.test(s);
const validTitle = (value) => validText(value, 90) && !/[\n\r\t\u202a-\u202e\u2066-\u2069]/u.test(value);
const workspaceKind = (kind) =>
  ['files', 'file', 'save', 'remove', 'day', 'save-day', 'check', 'ask'].includes(kind);
function validCommand(b) {
  const revision = typeof b.revision === 'string' && /^[1-9]\d{0,14}$/.test(b.revision);
  switch (b.kind) {
    case 'ask':
      return (
        fields(b, ['kind', 'input']) &&
        validText(b.input, 300) &&
        !/[\u202a-\u202e\u2066-\u2069]/u.test(b.input)
      );
    case 'day':
      return fields(b, ['kind', 'date']) && day.validDate(b.date);
    case 'save-day':
      return (
        fields(b, ['kind', 'date', 'input']) &&
        day.validDate(b.date) &&
        validText(b.input, 8000) &&
        !!day.parseList(b.input, true)
      );
    case 'check':
      return (
        fields(b, ['kind', 'id', 'revision', 'index', 'checked']) &&
        validId(b.id) &&
        revision &&
        typeof b.index === 'string' &&
        /^(0|[1-9]\d{0,2})$/.test(b.index) &&
        Number(b.index) < day.LIMIT &&
        ['0', '1'].includes(b.checked)
      );
    case 'files':
      return fields(b, ['kind']);
    case 'file':
      return fields(b, ['kind', 'id']) && validId(b.id);
    case 'remove':
      return fields(b, ['kind', 'id', 'revision']) && validId(b.id) && revision;
    case 'save':
      return (
        (fields(b, ['kind', 'title', 'input']) ||
          (fields(b, ['kind', 'title', 'input', 'id', 'revision']) && validId(b.id) && revision)) &&
        validTitle(b.title) &&
        validText(b.input, 8000)
      );
    default:
      return false;
  }
}

function parse(raw, scope) {
  if (raw === null) return { version: 1, tenantId: scope.tenantId, userId: scope.userId, items: [] };
  invariant(Buffer.byteLength(raw) <= MAX_BYTES);
  const data = JSON.parse(raw);
  invariant(
    fields(data, ['version', 'tenantId', 'userId', 'items']) &&
      data.version === 1 &&
      scope.tenantId === data.tenantId &&
      scope.userId === data.userId &&
      Array.isArray(data.items) &&
      data.items.length <= MAX_FILES
  );
  const seen = new Set();
  for (const r of data.items) {
    invariant(
      fields(r, ['id', 'revision', 'title', 'input', 'updatedAt']) &&
        validId(r.id) &&
        !seen.has(r.id) &&
        Number.isSafeInteger(r.revision) &&
        r.revision > 0 &&
        validTitle(r.title) &&
        validText(r.input, 8000) &&
        typeof r.updatedAt === 'string' &&
        new Date(r.updatedAt).toISOString() === r.updatedAt
    );
    seen.add(r.id);
  }
  return data;
}
function transact(scope, raw, body) {
  invariant(validCommand(body));
  const w = parse(raw, scope);
  const failure = (status, code) => ({ result: { status, code } });
  if (body.kind === 'files') {
    const items = w.items.map(({ id, revision, title, updatedAt }) => ({ id, revision, title, updatedAt }));
    return {
      result: {
        status: 200,
        code: 'WORKSPACE_FILES',
        items,
        bytes: Buffer.byteLength(raw || ''),
        maxBytes: MAX_BYTES,
        maxFiles: MAX_FILES
      }
    };
  }
  if (body.kind === 'ask')
    return { result: { status: 200, code: 'WORKSPACE_MATCHES', hits: searchFiles(w.items, body.input) } };
  if (body.kind === 'day' || body.kind === 'save-day') {
    const lists = day.readDay(w.items, body.date);
    if (body.kind === 'day') return { result: { status: 200, code: 'PERSONAL_DAY', ...lists } };
    if (day.alreadyAdded(lists.items, body.input))
      return { result: { status: 200, code: 'DAY_SAVED', duplicate: true } };
    if (lists.truncated || lists.count + day.parseList(body.input, true).length > day.LIMIT)
      return failure(409, 'DAY_FULL');
  }
  const index = w.items.findIndex((item) => item.id === body.id);
  if (body.id && index < 0) return failure(404, 'WORKSPACE_NOT_FOUND');
  const current = w.items[index];
  if (body.kind === 'file') return { result: { status: 200, code: 'WORKSPACE_FILE', item: current } };
  if (current && String(current.revision) !== body.revision) return failure(409, 'WORKSPACE_CHANGED');
  let { title, input } = body;
  if (body.kind === 'check') {
    title = current.title;
    input = day.toggle(current, Number(body.index), body.checked === '1');
    if (input === null) return failure(409, 'WORKSPACE_CHANGED');
    if (input === current.input)
      return { result: { status: 200, code: 'DAY_CHECKED', revision: current.revision } };
  }
  if (body.kind === 'save-day') title = day.titleFor(body.date);
  if (current) w.items.splice(index, 1);
  if (body.kind === 'remove')
    return { raw: JSON.stringify(w), result: { status: 200, code: 'WORKSPACE_REMOVED' } };
  const item = {
    id: current?.id ?? randomUUID(),
    revision: (current?.revision ?? 0) + 1,
    title: title.trim(),
    input,
    updatedAt: new Date().toISOString()
  };
  w.items.unshift(item);
  const updated = JSON.stringify(w);
  if (w.items.length > MAX_FILES || Buffer.byteLength(updated) > MAX_BYTES)
    return failure(409, 'WORKSPACE_FULL');
  if (body.kind === 'save-day')
    return { raw: updated, result: { status: 200, code: 'DAY_SAVED', duplicate: false } };
  if (body.kind === 'check')
    return { raw: updated, result: { status: 200, code: 'DAY_CHECKED', revision: item.revision } };
  return { raw: updated, result: { status: 200, code: 'WORKSPACE_SAVED', item } };
}
module.exports = { validCommand, workspaceKind, transact, parse, MAX_BYTES };
