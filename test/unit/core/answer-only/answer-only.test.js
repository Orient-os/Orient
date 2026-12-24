'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {createPersistencePrincipal}=require('../../../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../../../src/infrastructure/persistence/conversations/conversation-store');
const digest='a'.repeat(64), model='synthetic:local';
const principal=(userId='a',role='user',sessionId='session-a',tenantId='t')=>createPersistencePrincipal({userId,role,sessionId,tenantId});
const p=principal(),b=principal('b'),c=principal('c'),owner=principal('a','owner');
const tags=()=>({models:[{name:model,model,digest}]});
const answer=(content='إجابة اصطناعية')=>({model,message:{role:'assistant',content},done:true,done_reason:'stop'});
const ticket=(store,who=p)=>store.issueCreate(who);
const submit=(co,t,input='سؤال اصطناعي',who=p,signal)=>co.submit(who,{kind:'create',ticket:t.ticket,input},signal);
function makeGuard(opts={}){
 const {createLocalTextGuard}=require('../../../../src/core/answer-only/local-text-guard');
 const calls=[], fake={tags:async()=>{calls.push('tags');return tags();},chat:async body=>{calls.push(body);return answer(body.format?'{"disposition":"ANSWER_ONLY"}':undefined);}};
 const guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,transport:fake,...opts});
 return {guard,calls};
}
async function withStore(engine,fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-answer-only-'));let lock,store;
 try{lock=acquireMaintenanceLock({repoRoot:root});const open=()=>openConversationStore({engine,repoRoot:root,maintenanceLock:lock});store=open();
 const ctx={root,get store(){return store;},restart(){store.close();store=open();return store;}};
 await fn(ctx);
 }finally{store?.close();lock?.release();fs.rmSync(root,{recursive:true,force:true});}
}
function coordinator(store,guard){const {createAnswerOnlyCoordinator}=require('../../../../src/core/answer-only/coordinator');return createAnswerOnlyCoordinator({store,guard});}
function receipt(r){return {conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration};}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('flag strictly 0/1; default false; no consumer',()=>{
 const run=v=>{const env={...process.env};delete env.ORIENT_ANSWER_ONLY_ENABLED;if(v!==undefined)env.ORIENT_ANSWER_ONLY_ENABLED=v;return spawnSync(process.execPath,['-e','process.stdout.write(JSON.stringify(require("./src/core/config").answerOnlyEnabled))'],{env,encoding:'utf8'});};
 for(const [v,expected] of [[undefined,'false'],['0','false'],['1','true']]){const r=run(v);assert.equal(r.status,0);assert.equal(r.stdout,expected);}
 for(const v of ['','true',' 1','2','01'])assert.notEqual(run(v).status,0);
});
test('strict classifier enum only; ambiguity clarification and no instructions',()=>{
 const {parseDisposition}=require('../../../../src/core/answer-only/classifier-contract');
 for(const disposition of ['ANSWER_ONLY','ACTION','UNSUPPORTED_ACTION','CLARIFY'])assert.equal(parseDisposition(JSON.stringify({disposition})),disposition);
 for(const invalid of ['ANSWER_ONLY','{"disposition":"ANSWER_ONLY","tools":[]}','{"disposition":"ACTION","disposition":"ANSWER_ONLY"}','{"disposition":"unknown"}','{"disposition":"ANSWER_ONLY"} trailing','\u00a0{"disposition":"ANSWER_ONLY"}'])assert.equal(parseDisposition(invalid),'CLARIFY');
});
test('guard fails closed if isolation, fixed model, tags digest or context missing; no chat',async()=>{
 let chats=0;const transport={tags:async()=>({models:[{name:model,model,digest:'b'.repeat(64)}]}),chat:async()=>{chats++;return answer();}};
 const {guard}=makeGuard({transport});
 await assert.rejects(guard.verify(new AbortController().signal),{code:'ANSWER_UNAVAILABLE'});
 const {guard:noProof}=makeGuard({verifyIsolation:()=>false,transport});
 await assert.rejects(noProof.verify(new AbortController().signal),{code:'ANSWER_UNAVAILABLE'});
 assert.equal(chats,0);
});
test('guard denies malformed response and unsolicited toolcall alongside text',async()=>{
 const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>({...answer(),message:{role:'assistant',content:'text',tool_calls:[{function:{name:'send_mail',arguments:{}}}]}})}});
 await assert.rejects(guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),{code:'ANSWER_FAILED'});
});
test('guard checks digest before each dispatch; never caller model, tool, URL or options',async()=>{
 let n=0;const outbound=[];const {guard}=makeGuard({transport:{tags:async()=>++n===1?tags():{models:[]},chat:async body=>{outbound.push(body);return answer();}}});
 const result=await guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal);
 assert.equal(result,'إجابة اصطناعية');assert.equal(outbound[0].model,model);assert.equal(outbound[0].stream,false);assert.equal(Object.hasOwn(outbound[0],'tools'),false);
 await assert.rejects(guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),{code:'ANSWER_UNAVAILABLE'});assert.equal(outbound.length,1);
});
test('guard rejects near-budget context before model dispatch, not truncation',async()=>{
 const {guard,calls}=makeGuard({contextTokens:4096});
 await assert.rejects(guard.complete('answer',[{role:'user',content:'ع'.repeat(4000)}],new AbortController().signal),{code:'ANSWER_UNAVAILABLE'});assert.equal(calls.filter(x=>typeof x==='object').length,0);
});
for(const engine of ['json','sqlite']){
 const t=(name,fn)=>test(engine+' '+name,{skip:process.platform!=='linux'},()=>withStore(engine,fn));
 t('reserve before model text; final returned only after durable commit; history scoped',async({store:s})=>{
  const other=ticket(s,b),r=s.createAndReserve(b,other.ticket,'secret-other');s.commitTurn(b,{...receipt(r),answer:'other-answer'});
  const own=ticket(s),rr=s.createAndReserve(p,own.ticket,'own-first');s.commitTurn(p,{...receipt(rr),answer:'own-answer'});
  const issued=s.issueAppend(p,rr.conversationId);let seen=0;
  const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async body=>{
   seen++;assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'PENDING');
   assert.match(JSON.stringify(body.messages),/own-first/);assert.doesNotMatch(JSON.stringify(body.messages),/secret-other|other-answer/);
   return answer(body.format?'{"disposition":"ANSWER_ONLY"}':'رد حقيقي تجريبي');
  }}});
  const co=coordinator(s,guard),out=await co.submit(p,{kind:'append',ticket:issued.ticket,input:'التالي'});
  assert.equal(seen,2);assert.equal(out.state,'COMPLETED');assert.equal(out.answer,'رد حقيقي تجريبي');
  assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'COMPLETED');
  assert.equal(s.readOwn(p,issued.conversationId).turns.at(-1).answer,out.answer);
 });
 t('role, session, foreign ticket and request overrides refused; no model calls',async({store:s})=>{
  const {guard,calls}=makeGuard(),co=coordinator(s,guard),issued=ticket(s);
  for(const who of [owner,{...p},b,principal('a','user','other')]){
   const out=await submit(co,issued,'x',who);assert.notEqual(out.state,'COMPLETED');
  }
  const out=await co.submit(p,{kind:'create',ticket:issued.ticket,input:'x',model:'remote'});assert.notEqual(out.state,'COMPLETED');
  assert.equal(calls.filter(x=>typeof x==='object').length,0);
 });
 t('unsupported action and malformed classifier return static response with no second model call',async({store:s})=>{
  for(const text of ['{"disposition":"ACTION"}','{"disposition":"UNSUPPORTED_ACTION"}','{"disposition":"CLARIFY"}','bad']){
   let n=0;const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>{n++;return answer(text);}}});
   const co=coordinator(s,guard),out=await submit(co,ticket(s));assert.equal(n,1);assert.equal(out.state,'COMPLETED');assert.ok(out.answer);assert.notEqual(out.answer,text);
  }
 });
 t('unavailable local means zero inference and no reserve, even with external fake present',async({store:s})=>{
  let local=0,external=0;const {guard}=makeGuard({transport:{tags:async()=>({models:[]}),chat:async()=>{local++;return answer();}},external:{complete:()=>{external++;}}});
  const issued=ticket(s),out=await submit(coordinator(s,guard),issued);assert.equal(out.code,'ANSWER_UNAVAILABLE');assert.equal(local,0);assert.equal(external,0);assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'UNKNOWN');
 });
 t('abandoned pending refused, read no recovery, no dispatch',async ctx=>{
  const s=ctx.store,issued=ticket(s),r=s.createAndReserve(p,issued.ticket,'old');const next=ctx.restart();
  const {guard,calls}=makeGuard(),co=coordinator(next,guard);
  const out=await submit(co,{ticket:issued.ticket});assert.equal(out.code,'ANSWER_UNAVAILABLE');assert.equal(calls.filter(x=>typeof x==='object').length,0);
  assert.throws(()=>next.readOwn(p,r.conversationId),{code:'CONVERSATION_RECOVERY_REQUIRED'});
  next.reconcileOwn(p);assert.equal(next.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'INDETERMINATE');
 });
 t('scope and runtime busy without queue; abort ignoring provider holds slot and surfaces stalled',async({store:s})=>{
  const hold=deferred();let dispatch=0;
  const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>{dispatch++;return hold.promise;}}});
  const co=coordinator(s,guard),ac=new AbortController(),bc=new AbortController();
  const aTicket=ticket(s),bTicket=ticket(s,b),at=submit(co,aTicket,'a',p,ac.signal),bt=submit(co,bTicket,'b',b,bc.signal);
  await tick();assert.equal(dispatch,2);
  const ar=await submit(co,ticket(s), 'again',p);assert.equal(ar.code,'ANSWER_BUSY');assert.equal(ar.retryAfterSeconds,1);
  const cr=await submit(co,ticket(s,c),'c',c);assert.equal(cr.code,'ANSWER_BUSY');
  ac.abort();const cancelled=await at;assert.equal(cancelled.state,'CANCELLED');assert.equal(co.status(p).stalled,true);
  assert.equal((await submit(co,ticket(s,c),'c',c)).code,'ANSWER_BUSY');
  bc.abort();await bt;hold.resolve(answer('{"disposition":"ANSWER_ONLY"}'));await tick();
  assert.equal(co.status(p).stalled,false);assert.equal(s.lookupOwnRequest(p,aTicket.conversationId,aTicket.requestId).state,'CANCELLED');assert.equal(dispatch,2);
 });
 t('deletion aborts active attempt and late output cannot resurrect',async({store:s})=>{
  const hold=deferred();const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>hold.promise}});
  const co=coordinator(s,guard),issued=ticket(s),pending=submit(co,issued);await tick();s.deleteOwnConversation(p,issued.conversationId);
  const out=await pending;assert.notEqual(out.state,'COMPLETED');hold.resolve(answer('{"disposition":"ANSWER_ONLY"}'));await tick();assert.equal(s.readOwn(p,issued.conversationId),null);
 });
 t('commit exception is indeterminate; no answer returned and no replay',async({store:s})=>{
  const wrapped={...s,commitTurn(){throw new Error('synthetic raw secret');}}, {guard}=makeGuard(),co=coordinator(wrapped,guard),issued=ticket(s);
  const out=await submit(co,issued);assert.equal(out.state,'INDETERMINATE');assert.equal(Object.hasOwn(out,'answer'),false);assert.doesNotMatch(JSON.stringify(out),/raw secret/);
  assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'PENDING');
  assert.notEqual((await submit(co,issued)).state,'COMPLETED');
 });
}

test('actual loopback transport accepts pinned model, no redirect, no tools and no caller overrides',async t=>{
 const http=require('node:http'),requests=[];
 const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  requests.push({url:req.url,method:req.method,body:chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null});
  res.setHeader('content-type','application/json');
  if(req.url==='/api/tags')res.end(JSON.stringify(tags()));
  else if(req.url==='/api/chat')res.end(JSON.stringify(answer()));
  else{res.statusCode=500;res.end('{}');}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const {createLocalTextGuard}=require('../../../../src/core/answer-only/local-text-guard');
 const guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,port:server.address().port});
 assert.equal(await guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),'إجابة اصطناعية');
 assert.deepEqual(requests.map(x=>[x.method,x.url]),[['GET','/api/tags'],['POST','/api/chat']]);
 assert.equal(requests[1].body.model,model);assert.equal(Object.hasOwn(requests[1].body,'tools'),false);
});
test('actual loopback transport never follows redirect and does not send prompt',async t=>{
 const http=require('node:http'),requests=[];
 const server=http.createServer((req,res)=>{requests.push(req.url);res.statusCode=302;res.setHeader('location','http://127.0.0.1:'+server.address().port+'/forbidden');res.end();});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const {createLocalTextGuard}=require('../../../../src/core/answer-only/local-text-guard');
 const guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,port:server.address().port});
 await assert.rejects(guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),{code:'ANSWER_UNAVAILABLE'});
 assert.deepEqual(requests,['/api/tags']);
});
test('incomplete daemon response means termination unknown, not recyclable',async()=>{
 const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>({...answer(),done:false})}});
 await assert.rejects(guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),{code:'ANSWER_PROVIDER_STOP_UNKNOWN'});
});
test('unexpected top-level toolcall rejected even alongside text',async()=>{
 const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>({...answer(),tool_calls:[{}]})}});
 await assert.rejects(guard.complete('answer',[{role:'user',content:'x'}],new AbortController().signal),{code:'ANSWER_FAILED'});
});
for(const engine of ['json','sqlite']){
 const t=(name,fn)=>test(engine+' '+name,{skip:process.platform!=='linux'},()=>withStore(engine,fn));
 t('elapsed classifier deadline cannot start answer and timeout is persisted',async({store:s})=>{
  const original=performance.now.bind(performance);let now=original(),calls=0;
  const originalDescriptor=Object.getOwnPropertyDescriptor(performance,'now');
  Object.defineProperty(performance,'now',{configurable:true,value:()=>now});
  try{
   const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>{calls++;now+=10001;return answer('{"disposition":"ANSWER_ONLY"}');}}});
   const co=coordinator(s,guard),issued=ticket(s),out=await submit(co,issued);
   assert.equal(out.code,'ANSWER_TIMEOUT');assert.equal(out.state,'FAILED');assert.equal(calls,1);
   assert.equal(s.readOwn(p,issued.conversationId).turns[0].failureCode,'ANSWER_TIMEOUT');
  }finally{if(originalDescriptor)Object.defineProperty(performance,'now',originalDescriptor);else delete performance.now;}
 });
 t('elapsed answer and late commit never publish answer, no reissue',async({store:s})=>{
  const original=performance.now.bind(performance);let now=original(),calls=0;
  const originalDescriptor=Object.getOwnPropertyDescriptor(performance,'now');
  Object.defineProperty(performance,'now',{configurable:true,value:()=>now});
  try{
   const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async body=>{calls++;if(body.format)return answer('{"disposition":"ANSWER_ONLY"}');now+=45001;return answer();}}});
   const co=coordinator(s,guard),issued=ticket(s),out=await submit(co,issued);
   assert.equal(out.code,'ANSWER_TIMEOUT');assert.equal(out.state,'FAILED');assert.equal(calls,2);
   assert.equal(s.readOwn(p,issued.conversationId).turns[0].answer,null);
   const second=ticket(s),normal=makeGuard().guard,wrapped={...s,commitTurn(...args){const saved=s.commitTurn(...args);now+=5001;return saved;}};
   const c2=coordinator(wrapped,normal),late=await submit(c2,second);
   assert.equal(late.state,'INDETERMINATE');assert.equal(Object.hasOwn(late,'answer'),false);
   assert.equal(c2.lookup(p,second.conversationId,second.requestId).state,'COMPLETED');
   assert.notEqual((await submit(c2,second)).state,'COMPLETED');
  }finally{if(originalDescriptor)Object.defineProperty(performance,'now',originalDescriptor);else delete performance.now;}
 });
 t('RECOVERY_REQUIRED from history read never reconciles or dispatches text',async({store:s})=>{
  let recovery=0;const wrapped={...s,readOwn(){throw Object.assign(new Error('do not log'),{code:'CONVERSATION_RECOVERY_REQUIRED'});},reconcileOwn(){recovery++;}};
  const {guard,calls}=makeGuard(),co=coordinator(wrapped,guard),out=await submit(co,ticket(s));
  assert.equal(out.code,'ANSWER_UNAVAILABLE');assert.equal(recovery,0);assert.equal(calls.filter(x=>typeof x==='object').length,0);
 });
 t('daemon uncertain termination remains stalled after error, restart required',async({store:s})=>{
  const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>{throw Object.assign(new Error('secret'),{code:'ANSWER_PROVIDER_STOP_UNKNOWN'});}}});
  const co=coordinator(s,guard),issued=ticket(s),out=await submit(co,issued);
  assert.equal(out.code,'ANSWER_FAILED');assert.equal(co.status(p).stalled,true);assert.equal(co.status(p).restartRequired,true);
  assert.equal((await submit(co,ticket(s))).code,'ANSWER_BUSY');assert.equal(co.shutdown().restartRequired,true);
 });
}

test('timer fires while provider ignores abort; slot remains reserved until observed termination',{skip:process.platform!=='linux'},async t=>{
 await withStore('json',async({store:s})=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const hold=deferred();let dispatched=0;
  const {guard}=makeGuard({transport:{tags:async()=>tags(),chat:async()=>{dispatched++;return hold.promise;}}});
  const co=coordinator(s,guard),issued=ticket(s),pending=submit(co,issued);await tick();
  assert.equal(dispatched,1);t.mock.timers.tick(10000);
  const failed=await pending;assert.equal(failed.code,'ANSWER_TIMEOUT');assert.equal(failed.state,'FAILED');
  assert.equal(co.status(p).stalled,true);assert.equal((await submit(co,ticket(s))).code,'ANSWER_BUSY');
  hold.resolve(answer('{"disposition":"ANSWER_ONLY"}'));await tick();
  assert.equal(co.status(p).stalled,false);assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'FAILED');assert.equal(dispatched,1);
 });
});
