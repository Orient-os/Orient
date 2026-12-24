'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto'),{DatabaseSync}=require('node:sqlite');
const {createPersistencePrincipal}=require('../../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../../src/infrastructure/persistence/conversations/conversation-store');
const p=(id='a',sessionId=randomUUID(),tenantId='t')=>createPersistencePrincipal({role:'user',userId:id,tenantId,sessionId});
const a=p(),b=p('b'),other=p('a',randomUUID(),'other');
const code=c=>e=>e.code===c;
const f=(r,answer='reply')=>({conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration,answer});
function fixture(engine,fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-lifecycle-'));let lock,store;
 try {lock=acquireMaintenanceLock({repoRoot:root});const open=()=>openConversationStore({repoRoot:root,engine,maintenanceLock:lock});store=open();
 const dir=path.join(root,'data','agent','conversations-v2');
 const raw=principal=>{if(engine==='json'){const n=createHash('sha256').update(JSON.stringify([principal.tenantId,principal.userId])).digest('hex');return fs.readFileSync(path.join(dir,n+'.json'),'utf8');}
 const db=new DatabaseSync(path.join(dir,'conversations.sqlite'),{readOnly:true});try{return db.prepare('SELECT payload FROM conversation_aggregates WHERE tenant_id=? AND user_id=?').get(principal.tenantId,principal.userId)?.payload;}finally{db.close();}};
 const ctx={root,dir,raw,get store(){return store;},restart(){store.close();store=open();return store;}};return fn(ctx);
 }finally{if(store)store.close();if(lock)lock.release();fs.rmSync(root,{recursive:true,force:true});}
}
function create(s,principal=a,input='synthetic input'){const ticket=s.issueCreate(principal);return {ticket,r:s.createAndReserve(principal,ticket.ticket,input)};}
for(const engine of ['json','sqlite']){
 const t=(name,fn)=>test(engine+' lifecycle: '+name,{skip:process.platform!=='linux'},()=>fixture(engine,fn));
 t('delete A, exact ticket/request replay and late completion fail before/after restart; B is unaffected',ctx=>{
  let s=ctx.store;const A=create(s);s.commitTurn(a,f(A.r));const B=create(s);const foreign=create(s,b);s.commitTurn(b,f(foreign.r));
  const foreignBefore=ctx.raw(b);
  assert.equal(s.deleteOwnConversation(a,A.r.conversationId).deleted,true);
  assert.equal(s.readOwn(a,A.r.conversationId),null);
  assert.throws(()=>s.createAndReserve(a,A.ticket.ticket,'synthetic input'),code('CONVERSATION_TICKET_USED'));
  assert.throws(()=>s.issueAppend(a,A.r.conversationId),code('CONVERSATION_NOT_FOUND'));
  assert.throws(()=>s.commitTurn(a,f(A.r)),code('CONVERSATION_NOT_FOUND'));
  assert.equal(s.commitTurn(a,f(B.r)).state,'COMPLETED');
  assert.equal(ctx.raw(b),foreignBefore);
  s=ctx.restart();s.reconcileOwn(a);
  assert.throws(()=>s.createAndReserve(a,A.ticket.ticket,'synthetic input'),code('CONVERSATION_TICKET_INVALID'));
  assert.equal(s.lookupOwnRequest(a,A.r.conversationId,A.r.requestId).state,'UNKNOWN');
  assert.equal(s.readOwn(a,A.r.conversationId),null);
  assert.equal(s.readOwn(a,B.r.conversationId).turns[0].state,'COMPLETED');
  const exported=s.exportOwn(a);assert.equal(exported.conversations.length,1);assert.equal(exported.conversations[0].id,B.r.conversationId);
  assert.equal(ctx.raw(b),foreignBefore);
 });
 t('strict single use, operation/scope/session binding, scope cap, stale create and one pending',ctx=>{
  const s=ctx.store,t1=s.issueCreate(a),t2=s.issueCreate(a);
  assert.throws(()=>s.issueCreate(a),code('CONVERSATION_TICKET_SCOPE_LIMIT'));
  assert.throws(()=>s.createAndReserve(b,t1.ticket,'x'),code('CONVERSATION_TICKET_INVALID'));
  assert.throws(()=>s.createAndReserve(p('a'),t1.ticket,'x'),code('CONVERSATION_TICKET_INVALID'));
  assert.throws(()=>s.appendAndReserve(a,t1.ticket,'x'),code('CONVERSATION_TICKET_INVALID'));
  const r=s.createAndReserve(a,t1.ticket,'x');
  assert.throws(()=>s.createAndReserve(a,t1.ticket,'x'),code('CONVERSATION_TICKET_USED'));
  assert.throws(()=>s.createAndReserve(a,t2.ticket,'x'),code('CONVERSATION_CREATE_STALE'));
  const ticket=s.issueAppend(a,r.conversationId);
  assert.throws(()=>s.appendAndReserve(a,ticket.ticket,'x'),code('CONVERSATION_BUSY'));
  assert.throws(()=>s.appendAndReserve(a,ticket.ticket,'x'),code('CONVERSATION_TICKET_USED'));
  s.commitTurn(a,f(r));const A=s.issueAppend(a,r.conversationId);const r2=s.appendAndReserve(a,A.ticket,'second');
  assert.equal(r2.conversationId,r.conversationId);assert.notEqual(r2.requestId,r.requestId);
  assert.throws(()=>s.createAndReserve(a,s.issueCreate(a).ticket,'third'),code('CONVERSATION_BUSY'));
 });
 t('read path is non-mutating during abandoned pending; explicit recovery releases quota atomically',ctx=>{
  let s=ctx.store;const {r}=create(s);const before=ctx.raw(a);s=ctx.restart();
  assert.equal(JSON.parse(before).conversations[0].turns[0].reservedBytes>0,true);
  const originalExec=DatabaseSync.prototype.exec,originalRun=fs.renameSync;let mutations=0;
  try{
   DatabaseSync.prototype.exec=function(sql){if(/BEGIN IMMEDIATE|INSERT|UPDATE|DELETE|CHECKPOINT/i.test(sql))mutations++;return originalExec.call(this,sql);};
   fs.renameSync=function(...args){mutations++;return originalRun.apply(this,args);};
   for(const read of [()=>s.readOwn(a,r.conversationId),()=>s.listOwn(a),()=>s.exportOwn(a),()=>s.lookupOwnRequest(a,r.conversationId,r.requestId)])
     assert.throws(read,code('CONVERSATION_RECOVERY_REQUIRED'));
   assert.equal(mutations,0);assert.equal(ctx.raw(a),before);
  }finally{DatabaseSync.prototype.exec=originalExec;fs.renameSync=originalRun;}
  s.reconcileOwn(a);const after=JSON.parse(ctx.raw(a));assert.equal(after.conversations[0].turns[0].state,'INDETERMINATE');assert.equal(after.conversations[0].turns[0].reservedBytes,0);
  assert.equal(s.lookupOwnRequest(a,r.conversationId,r.requestId).state,'INDETERMINATE');
  assert.throws(()=>s.commitTurn(a,f(r)),code('CONVERSATION_TURN_CONFLICT'));
 });
 t('delete-all fences outstanding ticket, quota rejection preserves data, export exact allowlist',ctx=>{
  const s=ctx.store,A=create(s,a,' exact\n🙂 ');s.commitTurn(a,f(A.r,' answer '));
  const snapshot=s.exportOwn(a),before=ctx.raw(a);
  assert.deepEqual(Object.keys(snapshot),['schemaVersion','exportedAt','conversations']);assert.equal(snapshot.schemaVersion,2);
  const c=snapshot.conversations[0];assert.deepEqual(Object.keys(c),['id','createdAt','updatedAt','turns']);
  assert.deepEqual(Object.keys(c.turns[0]),['id','createdAt','endedAt','state','input','answer','failureCode']);
  assert.equal(c.turns[0].input,' exact\n🙂 ');assert.equal(c.turns[0].answer,' answer ');
  assert.equal(s.exportOwn(other).conversations.length,0);
  assert.throws(()=>s.setQuotaOwn(a,1),code('CONVERSATION_QUOTA_EXCEEDED'));assert.equal(ctx.raw(a),before);
  const ticket=s.issueCreate(a);s.deleteOwnHistory(a);const empty=JSON.parse(ctx.raw(a));assert.equal(empty.conversations.length,0);assert.ok(empty.createEpoch>JSON.parse(before).createEpoch);
  assert.throws(()=>s.createAndReserve(a,ticket.ticket,'x'),code('CONVERSATION_CREATE_STALE'));
  assert.equal(s.exportOwn(a).conversations.length,0);
  assert.equal(create(s).r.reserved,true);
 });
 t('disable blocks immediately and releases pending; delete scope destroys content and rejects resurrection',ctx=>{
  const s=ctx.store,{r}=create(s);let blocked=false;
  r.signal.addEventListener('abort',()=>{assert.throws(()=>s.readOwn(a,r.conversationId),code('CONVERSATION_SCOPE_DISABLED'));blocked=true;});
  s.disableOwnConversationScope(a);assert.equal(blocked,true);assert.equal(r.signal.aborted,true);
  const rec=JSON.parse(ctx.raw(a));assert.equal(rec.status,'DISABLED');assert.equal(rec.conversations[0].turns[0].state,'CANCELLED');assert.equal(rec.conversations[0].turns[0].reservedBytes,0);
  for(const action of [()=>s.readOwn(a,r.conversationId),()=>s.issueCreate(a),()=>s.exportOwn(a),()=>s.commitTurn(a,f(r))])assert.throws(action,code('CONVERSATION_SCOPE_DISABLED'));
  s.deleteOwnConversationScope(a);assert.equal(JSON.parse(ctx.raw(a)).status,'DELETED');assert.equal(JSON.parse(ctx.raw(a)).conversations.length,0);
  const next=ctx.restart();assert.throws(()=>next.issueCreate(a),code('CONVERSATION_SCOPE_DISABLED'));
 });
}

for(const engine of ['json','sqlite']){
 test(engine+' lifecycle: v1 root refused before v2 creation without touching legacy bytes',{skip:process.platform!=='linux'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-legacy-refusal-'));let lock;
  try{
   lock=acquireMaintenanceLock({repoRoot:root});
   const old=path.join(root,'data','agent','conversations-v1');fs.mkdirSync(old,{mode:0o700});
   fs.writeFileSync(path.join(old,'engine'),engine+'\n',{mode:0o600});
   const legacy=Buffer.from('synthetic legacy history');const f=path.join(old,engine==='json'?'legacy.json':'conversations.sqlite');
   fs.writeFileSync(f,legacy,{mode:0o600});
   assert.throws(()=>openConversationStore({repoRoot:root,engine,maintenanceLock:lock}),code('CONVERSATION_SCHEMA_UNSUPPORTED'));
   assert.equal(fs.existsSync(path.join(root,'data','agent','conversations-v2')),false);
   assert.deepEqual(fs.readFileSync(f),legacy);
  }finally{if(lock)lock.release();fs.rmSync(root,{recursive:true,force:true});}
 });
 test(engine+' lifecycle: delete live A aborts, old completion and append rejected; cursor is scoped and revision bound',{skip:process.platform!=='linux'},()=>fixture(engine,ctx=>{
  let s=ctx.store;const A=create(s);assert.equal(A.r.signal.aborted,false);s.deleteOwnConversation(a,A.r.conversationId);
  assert.equal(A.r.signal.aborted,true);
  assert.throws(()=>s.commitTurn(a,f(A.r)),code('CONVERSATION_NOT_FOUND'));
  const B=create(s);s.commitTurn(a,f(B.r));
  const C=create(s);s.commitTurn(a,f(C.r));
  const page=s.listOwn(a,{limit:1});assert.equal(page.conversations.length,1);assert.ok(page.nextCursor);
  assert.throws(()=>s.listOwn(b,{cursor:page.nextCursor}),code('CONVERSATION_CURSOR_INVALID'));
  assert.equal(s.listOwn(a,{cursor:page.nextCursor,limit:1}).conversations.length,1);
  s.deleteOwnConversation(a,B.r.conversationId);
  assert.throws(()=>s.listOwn(a,{cursor:page.nextCursor}),code('CONVERSATION_CURSOR_INVALID'));
  s=ctx.restart();assert.equal(s.readOwn(a,A.r.conversationId),null);
  assert.equal(s.readOwn(a,C.r.conversationId).turns[0].state,'COMPLETED');
 }));
 test(engine+' lifecycle: ticket capacity is bounded by scope first, globally second, invalid does not consume',{skip:process.platform!=='linux'},()=>fixture(engine,({store:s})=>{
  const t1=s.issueCreate(a),t2=s.issueCreate(a);
  for(let i=0;i<20;i++)assert.throws(()=>s.createAndReserve(a,t1.ticket.slice(0,-1)+'?', 'x'),code('CONVERSATION_TICKET_INVALID'));
  assert.throws(()=>s.issueCreate(a),code('CONVERSATION_TICKET_SCOPE_LIMIT'));
  for(let i=0;i<127;i++){s.issueCreate(p('ticket-'+i));s.issueCreate(p('ticket-'+i));}
  assert.throws(()=>s.issueCreate(a),code('CONVERSATION_TICKET_SCOPE_LIMIT'));
  assert.throws(()=>s.issueCreate(b),code('CONVERSATION_TICKET_LIMIT'));
  const r=s.createAndReserve(a,t1.ticket,'x');
  assert.equal(r.reserved,true);
  assert.doesNotThrow(()=>s.issueCreate(b));
  s.commitTurn(a,f(r));
  assert.throws(()=>s.createAndReserve(a,t2.ticket,'x'),code('CONVERSATION_CREATE_STALE'));
 }));
}

for(const engine of ['json','sqlite'])test(engine+' lifecycle: expired ticket does not consume registry capacity',{skip:process.platform!=='linux'},t=>fixture(engine,({store:s})=>{
 let now=1000;t.mock.method(performance,'now',()=>now);
 const one=s.issueCreate(a),two=s.issueCreate(a);
 now+=60001;
 assert.throws(()=>s.createAndReserve(a,one.ticket,'x'),code('CONVERSATION_TICKET_INVALID'));
 assert.throws(()=>s.createAndReserve(a,two.ticket,'x'),code('CONVERSATION_TICKET_INVALID'));
 const fresh=s.issueCreate(a);
 assert.notEqual(fresh.requestId,one.requestId);assert.equal(s.createAndReserve(a,fresh.ticket,'x').reserved,true);
}));
