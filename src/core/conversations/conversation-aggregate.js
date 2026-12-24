'use strict';

const { randomUUID } = require('node:crypto');
const { assertPersistencePrincipal } = require('../security/persistence-principal');

const QUOTA_BYTES = 8 * 1024 * 1024;
const INPUT_LIMIT = 4000;
const ANSWER_LIMIT = 12000;
// JSON may escape each UTF-16 code unit as six ASCII bytes. The fixed
// allowance covers replacing null fields, the terminal state/code, timestamps,
// and growth of revision/updatedAt, even at MAX_SAFE_INTEGER.
const RESERVED_BYTES = 6 * ANSWER_LIMIT + 512;
const STATES = new Set(['PENDING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INDETERMINATE']);
const FAILURES = new Set(['ANSWER_UNAVAILABLE', 'ANSWER_FAILED', 'ANSWER_TIMEOUT']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const errors = new Set([
  'CONVERSATION_PRINCIPAL_REQUIRED', 'CONVERSATION_STORAGE_UNAVAILABLE',
  'CONVERSATION_INPUT_INVALID', 'CONVERSATION_ANSWER_INVALID',
  'CONVERSATION_REQUEST_INVALID', 'CONVERSATION_REQUEST_CONFLICT',
  'CONVERSATION_NOT_FOUND', 'CONVERSATION_TURN_CONFLICT',
  'CONVERSATION_FAILURE_INVALID', 'CONVERSATION_BUSY', 'CONVERSATION_QUOTA_EXCEEDED',
  'CONVERSATION_PLATFORM_UNSUPPORTED'
]);

const issuedErrors = new WeakSet();
function fail(code) {
  // Never retain a filesystem/provider error as a cause, including raw text.
  const error = Object.assign(new Error(code), { code });
  issuedErrors.add(error);
  throw error;
}
function isContractError(error) { return issuedErrors.has(error) && errors.has(error.code); }
function invariant(condition) { if (!condition) fail('CONVERSATION_STORAGE_UNAVAILABLE'); }
function keys(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
function positive(value) { return Number.isSafeInteger(value) && value > 0; }
function validText(value, limit) { return typeof value === 'string' && value.length <= limit && value.isWellFormed(); }
function validId(value) { return typeof value === 'string' && UUID.test(value); }
function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
}

function ownScope(principal) {
  let issued;
  try { issued = assertPersistencePrincipal(principal); }
  catch { fail('CONVERSATION_PRINCIPAL_REQUIRED'); }
  if (issued.role !== 'user' || !issued.tenantId.isWellFormed() || !issued.userId.isWellFormed()) {
    fail('CONVERSATION_PRINCIPAL_REQUIRED');
  }
  return { tenantId: issued.tenantId, userId: issued.userId };
}
function empty(scope) {
  return { schemaVersion: 1, tenantId: scope.tenantId, userId: scope.userId,
    revision: 0, generation: 1, quotaBytes: QUOTA_BYTES, conversations: [] };
}
function serialize(record) { return JSON.stringify(record); }
function logicalBytes(record) {
  let bytes = Buffer.byteLength(serialize(record), 'utf8');
  for (const conversation of record.conversations) {
    for (const turn of conversation.turns) bytes += turn.reservedBytes;
  }
  return bytes;
}
function assertRecord(record, scope) {
  invariant(keys(record, ['schemaVersion','tenantId','userId','revision','generation','quotaBytes','conversations']) &&
    record.schemaVersion === 1 && record.tenantId === scope.tenantId && record.userId === scope.userId &&
    positive(record.revision) && positive(record.generation) && record.quotaBytes === QUOTA_BYTES &&
    Array.isArray(record.conversations));
  const conversationIds = new Set(), turnIds = new Set(), requests = new Set(), attempts = new Set();
  let pending = 0;
  for (const c of record.conversations) {
    invariant(keys(c, ['id','generation','createdAt','updatedAt','turns']) && validId(c.id) &&
      !conversationIds.has(c.id) && positive(c.generation) && utc(c.createdAt) && utc(c.updatedAt) &&
      Array.isArray(c.turns) && c.turns.length > 0);
    conversationIds.add(c.id);
    for (const t of c.turns) {
      invariant(keys(t,['id','requestId','createdAt','state','startedAt','endedAt','attemptId','input','answer','failureCode','reservedBytes']) &&
        validId(t.id) && !turnIds.has(t.id) && validId(t.requestId) && !requests.has(t.requestId) &&
        validId(t.attemptId) && !attempts.has(t.attemptId) && utc(t.createdAt) && utc(t.startedAt) &&
        validText(t.input,INPUT_LIMIT) && t.input.length > 0 && STATES.has(t.state));
      turnIds.add(t.id); requests.add(t.requestId); attempts.add(t.attemptId);
      if (t.state === 'PENDING') {
        pending++;
        invariant(t.answer === null && t.endedAt === null && t.failureCode === null && t.reservedBytes === RESERVED_BYTES);
      } else {
        invariant(utc(t.endedAt) && t.reservedBytes === 0);
        if (t.state === 'COMPLETED') invariant(validText(t.answer,ANSWER_LIMIT) && t.failureCode === null);
        else invariant(t.answer === null && (t.state === 'FAILED' ? FAILURES.has(t.failureCode) : t.failureCode === null));
      }
    }
  }
  invariant(pending <= 1 && logicalBytes(record) <= QUOTA_BYTES);
  return record;
}
function decode(raw, scope) {
  invariant(typeof raw === 'string' && raw.isWellFormed() && Buffer.byteLength(raw,'utf8') <= QUOTA_BYTES);
  let record;
  try { record = JSON.parse(raw); } catch { fail('CONVERSATION_STORAGE_UNAVAILABLE'); }
  invariant(serialize(record) === raw); // rejects alternate/duplicate-key encoding
  return assertRecord(record,scope);
}
function advance(record) {
  invariant(Number.isSafeInteger(record.revision) && record.revision < Number.MAX_SAFE_INTEGER);
  record.revision++;
}
function receipt(record, conversation, turn, reserved = false) {
  return { conversationId:conversation.id, turnId:turn.id, requestId:turn.requestId,
    attemptId:turn.attemptId, generation:record.generation, conversationGeneration:conversation.generation,
    state:turn.state, reserved };
}
function validateReserve(req) {
  if (!keys(req,['conversationId','requestId','generation','conversationGeneration','input']) ||
      !validId(req.conversationId) || !validId(req.requestId) || !positive(req.generation) ||
      !positive(req.conversationGeneration)) fail('CONVERSATION_REQUEST_INVALID');
  if (!validText(req.input,INPUT_LIMIT) || req.input.length === 0) fail('CONVERSATION_INPUT_INVALID');
}
function reserve(record, req) {
  validateReserve(req);
  if (record.generation !== req.generation) fail('CONVERSATION_REQUEST_CONFLICT');
  for (const conversation of record.conversations) {
    const existing = conversation.turns.find(turn => turn.requestId === req.requestId);
    if (existing) {
      if (conversation.id !== req.conversationId || conversation.generation !== req.conversationGeneration ||
          existing.input !== req.input) fail('CONVERSATION_REQUEST_CONFLICT');
      return { changed:false, result:receipt(record,conversation,existing) };
    }
  }
  if (record.conversations.some(c => c.turns.some(t => t.state === 'PENDING'))) fail('CONVERSATION_BUSY');
  const now = new Date().toISOString();
  let conversation = record.conversations.find(c => c.id === req.conversationId);
  if (!conversation) {
    if (req.conversationGeneration !== 1) fail('CONVERSATION_REQUEST_CONFLICT');
    conversation = { id:req.conversationId, generation:1, createdAt:now, updatedAt:now, turns:[] };
    record.conversations.push(conversation);
  } else if (conversation.generation !== req.conversationGeneration) fail('CONVERSATION_REQUEST_CONFLICT');
  const turn = { id:randomUUID(), requestId:req.requestId, createdAt:now, state:'PENDING',
    startedAt:now, endedAt:null, attemptId:randomUUID(), input:req.input, answer:null,
    failureCode:null, reservedBytes:RESERVED_BYTES };
  conversation.turns.push(turn);
  conversation.updatedAt = now;
  advance(record);
  if (logicalBytes(record) > QUOTA_BYTES) fail('CONVERSATION_QUOTA_EXCEEDED');
  return { changed:true, result:receipt(record,conversation,turn,true) };
}
function validateCompletion(req,state) {
  const expected = ['conversationId','turnId','attemptId','generation','conversationGeneration'];
  if (state === 'COMPLETED') expected.push('answer');
  if (state === 'FAILED') expected.push('failureCode');
  if (!keys(req,expected) || !validId(req.conversationId) || !validId(req.turnId) ||
      !validId(req.attemptId) || !positive(req.generation) || !positive(req.conversationGeneration))
    fail('CONVERSATION_REQUEST_INVALID');
  if (state === 'COMPLETED' && !validText(req.answer,ANSWER_LIMIT)) fail('CONVERSATION_ANSWER_INVALID');
  if (state === 'FAILED' && !FAILURES.has(req.failureCode)) fail('CONVERSATION_FAILURE_INVALID');
}

function transition(record, req, state) {
  validateCompletion(req,state);
  const conversation = record.conversations.find(c => c.id === req.conversationId);
  const turn = conversation?.turns.find(t => t.id === req.turnId);
  if (!turn) fail('CONVERSATION_NOT_FOUND');
  if (record.generation !== req.generation || conversation.generation !== req.conversationGeneration ||
      turn.attemptId !== req.attemptId || turn.state !== 'PENDING') fail('CONVERSATION_TURN_CONFLICT');
  const before = logicalBytes(record);
  const now = new Date().toISOString();
  turn.state = state;
  turn.endedAt = now;
  turn.answer = state === 'COMPLETED' ? req.answer : null;
  turn.failureCode = state === 'FAILED' ? req.failureCode : null;
  turn.reservedBytes = 0;
  conversation.updatedAt = now;
  advance(record);
  invariant(logicalBytes(record) <= before);
  return { changed:true, result:receipt(record,conversation,turn) };
}
function recover(record, activeAttempts) {
  for (const conversation of record.conversations) {
    const pending = conversation.turns.find(t => t.state === 'PENDING');
    if (pending && !activeAttempts.has(pending.attemptId)) {
      return transition(record,{conversationId:conversation.id,turnId:pending.id,
        attemptId:pending.attemptId,generation:record.generation,conversationGeneration:conversation.generation},'INDETERMINATE');
    }
  }
  return { changed:false };
}

module.exports = { QUOTA_BYTES,INPUT_LIMIT,ANSWER_LIMIT,RESERVED_BYTES,fail,isContractError,invariant,
  ownScope,empty,serialize,decode,assertRecord,logicalBytes,reserve,transition,recover,validId,validateCompletion,validateReserve };
