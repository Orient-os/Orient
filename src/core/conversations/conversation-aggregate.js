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
// Keep lifecycle metadata growth (revision, epochs and status) writable at quota.
const LIFECYCLE_HEADROOM = 128;
const STATES = new Set(['PENDING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INDETERMINATE']);
const FAILURES = new Set(['ANSWER_UNAVAILABLE', 'ANSWER_FAILED', 'ANSWER_TIMEOUT']);
const validFailure=(code,version)=>FAILURES.has(code)||(version===3&&code==='LOCAL_MODEL_NOT_READY');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const errors = new Set([
  'CONVERSATION_PRINCIPAL_REQUIRED', 'CONVERSATION_STORAGE_UNAVAILABLE',
  'CONVERSATION_INPUT_INVALID', 'CONVERSATION_ANSWER_INVALID',
  'CONVERSATION_REQUEST_INVALID', 'CONVERSATION_REQUEST_CONFLICT',
  'CONVERSATION_NOT_FOUND', 'CONVERSATION_TURN_CONFLICT',
  'CONVERSATION_FAILURE_INVALID', 'CONVERSATION_BUSY', 'CONVERSATION_QUOTA_EXCEEDED',
  'CONVERSATION_PLATFORM_UNSUPPORTED', 'CONVERSATION_SCHEMA_UNSUPPORTED',
  'CONVERSATION_TICKET_INVALID', 'CONVERSATION_TICKET_USED', 'CONVERSATION_TICKET_SCOPE_LIMIT',
  'CONVERSATION_TICKET_LIMIT', 'CONVERSATION_CREATE_STALE', 'CONVERSATION_RECOVERY_REQUIRED',
  'CONVERSATION_SCOPE_DISABLED', 'CONVERSATION_CURSOR_INVALID'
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
function empty(scope,version=2) {
  invariant(version===2||version===3);
  return { schemaVersion: version, tenantId: scope.tenantId, userId: scope.userId,
    revision: 0, generation: 1, createEpoch: 1, status:'ACTIVE', quotaBytes: QUOTA_BYTES, conversations: [] };
}
function serialize(record) { return JSON.stringify(record); }
function logicalBytes(record) {
  let bytes = Buffer.byteLength(serialize(record), 'utf8');
  for (const conversation of record.conversations) {
    for (const turn of conversation.turns) bytes += turn.reservedBytes;
  }
  return bytes;
}
function assertRecord(record, scope,version=2) {
  invariant(version===2||version===3);
  invariant(keys(record, ['schemaVersion','tenantId','userId','revision','generation','createEpoch','status','quotaBytes','conversations']) &&
    record.schemaVersion === version && record.tenantId === scope.tenantId && record.userId === scope.userId &&
    positive(record.revision) && positive(record.generation) && positive(record.createEpoch) &&
    ['ACTIVE','DISABLED','DELETED'].includes(record.status) && positive(record.quotaBytes) && record.quotaBytes <= QUOTA_BYTES &&
    Array.isArray(record.conversations));
  const conversationIds = new Set(), turnIds = new Set(), requests = new Set(), attempts = new Set();
  let pending = 0;
  for (const c of record.conversations) {
    invariant(keys(c, ['id','generation','createdAt','updatedAt','turns']) && validId(c.id) &&
      !conversationIds.has(c.id) && positive(c.generation) && utc(c.createdAt) && utc(c.updatedAt) &&
      Array.isArray(c.turns) && c.turns.length > 0);
    conversationIds.add(c.id);
    for (const t of c.turns) {
      const fields=['id','requestId','createdAt','state','startedAt','endedAt','attemptId','input','answer','failureCode','reservedBytes'];
      if(version===3)fields.push('source');
      invariant(keys(t,fields) && (version!==3||t.source==='LOCAL') &&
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
        else invariant(t.answer === null && (t.state === 'FAILED' ? validFailure(t.failureCode,version) : t.failureCode === null));
      }
    }
  }
  invariant(pending <= 1 && logicalBytes(record) <= record.quotaBytes &&
    (record.status === 'ACTIVE' || pending === 0) &&
    (record.status !== 'DELETED' || record.conversations.length === 0));
  return record;
}
function decode(raw, scope,version=2) {
  invariant(typeof raw === 'string' && raw.isWellFormed() && Buffer.byteLength(raw,'utf8') <= QUOTA_BYTES);
  let record;
  try { record = JSON.parse(raw); } catch { fail('CONVERSATION_STORAGE_UNAVAILABLE'); }
  if (record?.schemaVersion !== version) fail('CONVERSATION_SCHEMA_UNSUPPORTED');
  invariant(serialize(record) === raw); // rejects alternate/duplicate-key encoding
  return assertRecord(record,scope,version);
}
function advance(record) {
  invariant(Number.isSafeInteger(record.revision) && record.revision < Number.MAX_SAFE_INTEGER);
  record.revision++;
}
function receipt(record, conversation, turn, reserved = false) {
  return { conversationId:conversation.id, turnId:turn.id, requestId:turn.requestId,
    attemptId:turn.attemptId, generation:record.generation, conversationGeneration:conversation.generation,
    state:turn.state, reserved, ...(record.schemaVersion===3?{source:turn.source,failureCode:turn.failureCode}:{}) };
}
function validateReserve(req) {
  if (!keys(req,['conversationId','requestId','generation','conversationGeneration','input']) ||
      !validId(req.conversationId) || !validId(req.requestId) || !positive(req.generation) ||
      !positive(req.conversationGeneration)) fail('CONVERSATION_REQUEST_INVALID');
  if (!validText(req.input,INPUT_LIMIT) || req.input.length === 0) fail('CONVERSATION_INPUT_INVALID');
}
function bump(record,key) {
  invariant(positive(record[key]) && record[key] < Number.MAX_SAFE_INTEGER);
  record[key]++;
}
function assertActive(record) {
  if(record && record.status !== 'ACTIVE') fail('CONVERSATION_SCOPE_DISABLED');
}
function reserve(record, req, kind, createEpoch) {
  validateReserve(req);
  assertActive(record);
  if (kind === 'create' && record.createEpoch !== createEpoch) fail('CONVERSATION_CREATE_STALE');
  if (record.generation !== req.generation) fail('CONVERSATION_REQUEST_CONFLICT');
  if (record.conversations.some(c=>c.turns.some(t=>t.requestId===req.requestId))) fail('CONVERSATION_REQUEST_CONFLICT');
  if (record.conversations.some(c => c.turns.some(t => t.state === 'PENDING'))) fail('CONVERSATION_BUSY');
  const now = new Date().toISOString();
  let conversation = record.conversations.find(c => c.id === req.conversationId);
  if (kind === 'create') {
    if (conversation || req.conversationGeneration !== 1) fail('CONVERSATION_REQUEST_CONFLICT');
    conversation = { id:req.conversationId, generation:1, createdAt:now, updatedAt:now, turns:[] };
    record.conversations.push(conversation);
    bump(record,'createEpoch');
  } else {
    if (!conversation) fail('CONVERSATION_NOT_FOUND');
    if(conversation.generation!==req.conversationGeneration)fail('CONVERSATION_REQUEST_CONFLICT');
  }
  const turn = { id:randomUUID(), requestId:req.requestId, createdAt:now, state:'PENDING',
    startedAt:now, endedAt:null, attemptId:randomUUID(), input:req.input, answer:null,
    failureCode:null, reservedBytes:RESERVED_BYTES };
  if(record.schemaVersion===3)turn.source='LOCAL';
  conversation.turns.push(turn);
  conversation.updatedAt = now;
  advance(record);
  if (logicalBytes(record)+LIFECYCLE_HEADROOM > record.quotaBytes) fail('CONVERSATION_QUOTA_EXCEEDED');
  return { changed:true, result:receipt(record,conversation,turn,true) };
}
function deleteHistory(record, id) {
  assertActive(record);
  const old=record.conversations.length;
  record.conversations=id===undefined?[]:record.conversations.filter(c=>c.id!==id);
  if(id!==undefined&&old===record.conversations.length)fail('CONVERSATION_NOT_FOUND');
  bump(record,'createEpoch');
  if(id===undefined)bump(record,'generation');
  advance(record);
  return {changed:true,result:Object.freeze({deleted:true})};
}
function disableScope(record, remove) {
  if(record.status==='DELETED')return {changed:false,result:Object.freeze({status:'DELETED'})};
  if(record.status==='DISABLED'&&!remove)return {changed:false,result:Object.freeze({status:'DISABLED'})};
  const now=new Date().toISOString();
  if(remove)record.conversations=[];
  else for(const c of record.conversations)for(const t of c.turns)if(t.state==='PENDING'){
    t.state='CANCELLED';t.endedAt=now;t.reservedBytes=0;c.updatedAt=now;
  }
  record.status=remove?'DELETED':'DISABLED';
  bump(record,'createEpoch');bump(record,'generation');advance(record);
  return {changed:true,result:Object.freeze({status:record.status})};
}
function setQuota(record,quotaBytes) {
  assertActive(record);
  if(!positive(quotaBytes)||quotaBytes>QUOTA_BYTES)fail('CONVERSATION_REQUEST_INVALID');
  record.quotaBytes=quotaBytes;advance(record);
  if(logicalBytes(record)+LIFECYCLE_HEADROOM>quotaBytes)fail('CONVERSATION_QUOTA_EXCEEDED');
  return {changed:true,result:Object.freeze({quotaBytes})};
}
function validateCompletion(req,state,version=2) {
  const expected = ['conversationId','turnId','attemptId','generation','conversationGeneration'];
  if (state === 'COMPLETED') expected.push('answer');
  if (state === 'FAILED') expected.push('failureCode');
  if (!keys(req,expected) || !validId(req.conversationId) || !validId(req.turnId) ||
      !validId(req.attemptId) || !positive(req.generation) || !positive(req.conversationGeneration))
    fail('CONVERSATION_REQUEST_INVALID');
  if (state === 'COMPLETED' && !validText(req.answer,ANSWER_LIMIT)) fail('CONVERSATION_ANSWER_INVALID');
  if (state === 'FAILED' && !validFailure(req.failureCode,version)) fail('CONVERSATION_FAILURE_INVALID');
}

function transition(record, req, state) {
  validateCompletion(req,state,record.schemaVersion);
  assertActive(record);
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
  ownScope,empty,serialize,decode,assertRecord,logicalBytes,reserve,transition,recover,validId,validateCompletion,validateReserve,assertActive,deleteHistory,disableScope,setQuota };
