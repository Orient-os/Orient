'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {createPersistencePrincipal}=require('../../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../../src/infrastructure/persistence/conversations/conversation-store');
const principal=(userId,tenantId='local')=>createPersistencePrincipal({role:'user',userId,tenantId,sessionId:randomUUID()});
const rootOf=(root,n)=>path.join(root,'data','agent','conversations-v'+n);
const opts=(root,lock,engine,schemaVersion=3)=>({repoRoot:root,maintenanceLock:lock,engine,schemaVersion});
for(const engine of ['json','sqlite']){
 test(engine+' v3 atomic local unavailable receipt, isolation, reopen, pending compatible',{skip:process.platform!=='linux'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-conversation-v3-'));const lock=acquireMaintenanceLock({repoRoot:root});
  let store;try{
   const a=principal('a'),b=principal('b'),foreign=principal('a','other');
   store=openConversationStore(opts(root,lock,engine));
   const ticket=store.issueCreate(a);
   const r=store.recordLocalNotReady(a,'create',ticket.ticket,'س'.repeat(4000));
   assert.equal(r.state,'FAILED');assert.equal(r.failureCode,'LOCAL_MODEL_NOT_READY');assert.equal(r.source,'LOCAL');
   assert.equal(r.reserved,false);assert.equal(r.requestId,ticket.requestId);
   const expected={state:'FAILED',conversationId:ticket.conversationId,turnId:r.turnId,reserved:false,source:'LOCAL',failureCode:'LOCAL_MODEL_NOT_READY'};
   assert.deepEqual(store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),expected);
   for(const p of [b,foreign])assert.deepEqual(store.lookupOwnRequest(p,ticket.conversationId,ticket.requestId),{state:'UNKNOWN',reserved:false});
   assert.throws(()=>store.recordLocalNotReady(a,'create',ticket.ticket,'again'),{code:'CONVERSATION_TICKET_USED'});
   const snapshot=store.exportOwn(a);
   assert.equal(snapshot.schemaVersion,3);assert.equal(snapshot.conversations[0].turns.length,1);
   assert.equal(snapshot.conversations[0].turns[0].input,'س'.repeat(4000));
   assert.equal(snapshot.conversations[0].turns[0].answer,null);
   assert.equal(snapshot.conversations[0].turns[0].source,'LOCAL');
   assert.equal(snapshot.conversations[0].turns[0].failureCode,'LOCAL_MODEL_NOT_READY');
   assert.equal(fs.existsSync(rootOf(root,2)),false);
   assert.throws(()=>openConversationStore(opts(root,lock,engine,2)),{code:'CONVERSATION_SCHEMA_UNSUPPORTED'});
   const pendingTicket=store.issueAppend(a,ticket.conversationId);
   const pending=store.appendAndReserve(a,pendingTicket.ticket,'future synthetic pending');
   assert.equal(pending.state,'PENDING');
   const cancelledTicket=store.issueCreate(b);
   assert.equal(store.cancelTicket(b,'create',cancelledTicket.ticket).cancelled,true);
   assert.throws(()=>store.recordLocalNotReady(b,'create',cancelledTicket.ticket,'no turn'),{code:'CONVERSATION_TICKET_USED'});
   assert.equal(store.exportOwn(b).conversations.length,0);
   const expired=store.issueCreate(b);
   const priorNow=performance.now.bind(performance),descriptor=Object.getOwnPropertyDescriptor(performance,'now');
   Object.defineProperty(performance,'now',{configurable:true,value:()=>priorNow()+61000});
   try{
    assert.throws(()=>store.recordLocalNotReady(b,'create',expired.ticket,'no turn after expiry'),{code:'CONVERSATION_TICKET_INVALID'});
    assert.throws(()=>store.cancelTicket(b,'create',expired.ticket),{code:'CONVERSATION_TICKET_INVALID'});
    assert.deepEqual(store.lookupOwnRequest(b,expired.conversationId,expired.requestId),{state:'UNKNOWN',reserved:false});
   }finally{if(descriptor)Object.defineProperty(performance,'now',descriptor);else delete performance.now;}
   store.close();store=openConversationStore(opts(root,lock,engine));
   assert.throws(()=>store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),{code:'CONVERSATION_RECOVERY_REQUIRED'});
   assert.equal(store.reconcileOwn(a).reconciled,true);
   assert.deepEqual(store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),expected);
   assert.equal(store.lookupOwnRequest(a,pendingTicket.conversationId,pendingTicket.requestId).state,'INDETERMINATE');
   const next=store.issueAppend(a,ticket.conversationId);
   assert.equal(store.recordLocalNotReady(a,'append',next.ticket,'second').state,'FAILED');
   assert.equal(store.exportOwn(a).conversations[0].turns.length,3);
  }finally{store?.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}
 });
 for(const legacy of [1,2])test(engine+' v3 refuses v'+legacy+' marker before writing new root',{skip:process.platform!=='linux'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-conversation-legacy-'));const lock=acquireMaintenanceLock({repoRoot:root});
  let store;try{
   const old=rootOf(root,legacy);fs.mkdirSync(old,{mode:0o700});fs.writeFileSync(path.join(old,'engine'),engine+'\n',{mode:0o600});
   assert.throws(()=>{store=openConversationStore(opts(root,lock,engine));},{code:'CONVERSATION_SCHEMA_UNSUPPORTED'});
   assert.equal(fs.existsSync(rootOf(root,3)),false);
   assert.equal(fs.readFileSync(path.join(old,'engine'),'utf8'),engine+'\n');
  }finally{store?.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}
 });
}

test('v3 schema version, exact LOCAL source, and failure allowlist cannot be silently weakened',()=>{
 const {empty,reserve,transition,decode}=require('../../../src/core/conversations/conversation-aggregate');
 const scope={tenantId:'local',userId:'scope'},record=empty(scope,3);
 const r=reserve(record,{conversationId:randomUUID(),requestId:randomUUID(),generation:1,conversationGeneration:1,input:'fixture'},'create',1).result;
 const key={conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration};
 transition(record,{...key,failureCode:'LOCAL_MODEL_NOT_READY'},'FAILED');
 const raw=JSON.stringify(record);
 assert.equal(decode(raw,scope,3).conversations[0].turns[0].source,'LOCAL');
 assert.throws(()=>decode(raw,scope,2),{code:'CONVERSATION_SCHEMA_UNSUPPORTED'});
 for(const mutate of [
  t=>{delete t.source;},t=>{t.source='REMOTE';},t=>{t.failureCode='raw error';},
  t=>{t.reservedBytes=1;},t=>{t.answer='not a real answer';},t=>{t.provider='unapproved';}
 ]){
  const copy=JSON.parse(raw);mutate(copy.conversations[0].turns[0]);
  assert.throws(()=>decode(JSON.stringify(copy),scope,3),{code:'CONVERSATION_STORAGE_UNAVAILABLE'});
 }
 const legacy=empty(scope,2),old=reserve(legacy,{conversationId:randomUUID(),requestId:randomUUID(),generation:1,conversationGeneration:1,input:'legacy'},'create',1).result;
 assert.throws(()=>transition(legacy,{conversationId:old.conversationId,turnId:old.turnId,attemptId:old.attemptId,
  generation:old.generation,conversationGeneration:old.conversationGeneration,failureCode:'LOCAL_MODEL_NOT_READY'},'FAILED'),{code:'CONVERSATION_FAILURE_INVALID'});
});

for(const engine of ['json','sqlite'])test(engine+' static replies atomic, own exact receipt, no arbitrary answer',{skip:process.platform!=='linux'},()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-static-v3-'));const lock=acquireMaintenanceLock({repoRoot:root});let store;
 try{
  const a=principal('a'),b=principal('b'),foreign=principal('a','elsewhere');
  store=openConversationStore(opts(root,lock,engine));
  const ticket=store.issueCreate(a),input='احجز فندق';
  const expected='مسار الإجابة ده لا ينفذ إجراءات ولا يفتح ملفات أو خدمات. أقدر أساعدك بالنص المتاح فقط.';
  assert.equal(typeof store.recordLocalStaticReply,'function');
  for(const bad of ['ANSWER_ONLY','forged answer','CLARIFY'])assert.throws(()=>store.recordLocalStaticReply(a,'create',ticket.ticket,input,bad),{code:'CONVERSATION_REQUEST_INVALID'});
  for(const p of [b,foreign])assert.throws(()=>store.recordLocalStaticReply(p,'create',ticket.ticket,input,'ACTION'),{code:'CONVERSATION_TICKET_INVALID'});
  assert.deepEqual(store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),{state:'UNKNOWN',reserved:false});
  const r=store.recordLocalStaticReply(a,'create',ticket.ticket,input,'ACTION');
  assert.equal(r.state,'COMPLETED');assert.equal(r.source,'LOCAL');assert.equal(r.failureCode,null);assert.equal(r.reserved,false);assert.equal(r.answer,expected);
  const receipt={state:'COMPLETED',conversationId:ticket.conversationId,turnId:r.turnId,reserved:false,source:'LOCAL',failureCode:null,answer:expected};
  assert.deepEqual(store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),receipt);
  for(const p of [b,foreign])assert.deepEqual(store.lookupOwnRequest(p,ticket.conversationId,ticket.requestId),{state:'UNKNOWN',reserved:false});
  assert.throws(()=>store.recordLocalStaticReply(a,'create',ticket.ticket,input,'ACTION'),{code:'CONVERSATION_TICKET_USED'});
  store.close();store=openConversationStore(opts(root,lock,engine));
  assert.equal(store.reconcileOwn(a).reconciled,false);
  assert.deepEqual(store.lookupOwnRequest(a,ticket.conversationId,ticket.requestId),receipt);
  assert.equal(store.readOwn(a,ticket.conversationId).turns.length,1);
  assert.equal(store.readOwn(a,ticket.conversationId).turns[0].answer,expected);
 }finally{store?.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}
});
