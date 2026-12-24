'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {createPersistencePrincipal}=require('../../../../../src/core/security/persistence-principal');
const {createByokSessionGrants}=require('../../../../../src/core/answer-only/byok/session-grants');
const catalog=require('../../../../../src/core/model/provider-catalog');
const {ANSWER_SYSTEM}=require('../../../../../src/core/answer-only/classifier-contract');
const principal=(userId='a',tenantId='tenant',sessionId='s',role='user')=>createPersistencePrincipal({userId,tenantId,sessionId,role});
const a=principal(),foreign=[principal('b'),principal('a','other'),principal('a','tenant','different'),principal('a','tenant','s','owner'),{...a}];
const key='SYNTHETIC_TRANSPORT_KEY_0123456789',rotated='SYNTHETIC_ROTATED_KEY_0123456789';
const cid='10000000-0000-4000-8000-000000000001',tid='10000000-0000-4000-8000-000000000002',otherCid='10000000-0000-4000-8000-000000000003';
const req=()=>({conversationId:cid,turnId:tid,input:'CURRENT_MARKER سؤال'});
const selection=(contextScope='CURRENT_ONLY',providerId='openai')=>{const c=catalog.get(providerId);return {providerId,model:c.defaultModel,origin:new URL(c.endpoint).origin,contextScope};};
const forbidden=['OTHER_CHAT_MARKER','LOCAL_MEMORY_MARKER','IDENTITY_MARKER','FAILED_MARKER','CANCELLED_MARKER','INDETERMINATE_MARKER','ACCOUNT_MARKER'];
const completed=(i='1')=>({id:'completed-'+i,state:'COMPLETED',input:'HISTORY_INPUT_MARKER_'+i,answer:'HISTORY_ANSWER_MARKER_'+i});
const state=(s,i)=>({id:s,state:s,input:i,answer:null});
const fixture=({reply,timeoutMs=1000,initialKey=true}={})=>{
 let now=1000,records=new Map();
 const c={id:cid,createdAt:'unused',updatedAt:'unused',identity:'IDENTITY_MARKER',memory:'LOCAL_MEMORY_MARKER',account:'ACCOUNT_MARKER',
  turns:[completed(),state('FAILED','FAILED_MARKER'),state('CANCELLED','CANCELLED_MARKER'),state('INDETERMINATE','INDETERMINATE_MARKER'),{id:tid,state:'PENDING',input:req().input,answer:null}]};
 records.set(cid,c);records.set(otherCid,{id:otherCid,turns:[{...completed(),input:'OTHER_CHAT_MARKER'}]});
 const reads=[],calls=[],authCopies=[],signals=[],store={readOwn(p,id){reads.push([p,id]);return p.tenantId===a.tenantId&&p.userId===a.userId?records.get(id)||null:null;}};
 const wire=packet=>{
  const {url,method,headers,body,signal}=packet;
  calls.push({url,method,contentType:headers['content-type'],body});
  authCopies.push(headers.authorization);signals.push(signal);
  assert.equal(headers.authorization.toString(),'Bearer '+key);
  return reply?reply(packet):{status:200,answer:'نص إجابة'};
 };
 const g=createByokSessionGrants({now:()=>now,store,wire,timeoutMs});
 if(initialKey)assert.equal(g.setKey(a,'openai',key).code,'BYOK_KEY_SET');
 return {g,c,records,calls,reads,authCopies,signals,advance:n=>now+=n};
};
const preview=(f,s=selection(),r=req(),p=a)=>{const v=f.g.preview(p,s,r);assert.equal(v.code,'BYOK_PREVIEW');return v;};
const approve=(f,v,s=selection(),r=req(),p=a)=>assert.equal(f.g.approvePreview(p,v.handle,s,r).code,'BYOK_PREVIEW_APPROVED');
const send=(f,v,s=selection(),r=req(),p=a)=>f.g.dispatch(p,v.handle,s,r);
const notDispatched=r=>assert.equal(r.transmission,'NOT_DISPATCHED');
function networkSpies(t){
 const no=()=>{throw Error('synthetic network spy');};
 return [[globalThis,'fetch'],[require('node:http'),'request'],[require('node:http'),'get'],[require('node:https'),'request'],[require('node:https'),'get'],[require('node:net'),'connect'],[require('node:net'),'createConnection'],[require('node:net').Socket.prototype,'connect'],[require('node:tls'),'connect'],[require('node:dns'),'lookup'],[require('node:dns'),'resolve'],[require('node:dns').promises,'lookup'],[require('node:dns').promises,'resolve'],[require('node:dgram'),'createSocket'],[require('node:dgram').Socket.prototype,'send']].map(([target,name])=>({target,name,spy:t.mock.method(target,name,no)}));
}
function noSecrets(value){
 const s=JSON.stringify(value,(_k,v)=>v instanceof Error?{message:v.message,stack:v.stack,...v}:v);
 for(const v of [key,Buffer.from(key).toString('base64'),Buffer.from(key).toString('base64url'),Buffer.from(key).toString('hex'),createHash('sha256').update(key).digest('hex')])assert(!s.includes(v),'secret canary leaked');
}
test('network detectors self-test with mock invocations, never connect',t=>{
 for(const {target,name,spy} of networkSpies(t)){assert.throws(()=>target[name](),/synthetic network spy/);assert.equal(spy.mock.callCount(),1);}
});
test('canary detector itself detects raw and derived key',()=>{
 for(const v of [key,Buffer.from(key).toString('base64'),Buffer.from(key).toString('base64url'),Buffer.from(key).toString('hex'),createHash('sha256').update(key).digest('hex')])for(const sink of [{status:{value:v}},{receipt:{value:v}},{error:new Error(v)},{log:[v]}])assert.throws(()=>noSecrets(sink),/secret canary/);
});
test('current only exact preview is frozen and matches one capture body; no other data or network',async t=>{
 const spies=networkSpies(t),logs=['log','warn','error'].map(name=>t.mock.method(console,name,()=>{throw Error('unexpected log');})),f=fixture(),v=preview(f);
 assert.equal(v.url,'https://api.openai.com/v1/chat/completions');
 assert.equal(v.model,selection().model);assert.equal(v.contextScope,'CURRENT_ONLY');
 assert.deepEqual(v.messages,[{role:'system',content:ANSWER_SYSTEM},{role:'user',content:req().input}]);
 assert(Object.isFrozen(v.messages)&&v.messages.every(Object.isFrozen));assert(Object.isFrozen(v.handle));
 assert.throws(()=>{v.messages[1].content='widened';},TypeError);
 assert.deepEqual(Object.keys(v.handle),[]);
 approve(f,v);const r=await send(f,v);
 assert.deepEqual(r,{code:'REMOTE_ANSWER',transmission:'SENT',answer:'نص إجابة'});
 assert.equal(f.calls.length,1);assert.deepEqual(f.calls[0],{url:v.url,method:'POST',contentType:'application/json',body:JSON.stringify({model:v.model,messages:v.messages})});
 for(const needle of [...forbidden,'HISTORY_INPUT_MARKER','HISTORY_ANSWER_MARKER',cid,tid,key])assert(!f.calls[0].body.includes(needle));
 assert(f.reads.every(([p,id])=>p===a&&id===cid));assert(f.authCopies[0].every(x=>x===0));
 for(const {spy} of spies)assert.equal(spy.mock.callCount(),0);for(const spy of logs)assert.equal(spy.mock.callCount(),0);
 noSecrets([v,r,f.g.status(a,'openai'),f.g.stats()]);
 notDispatched(await send(f,v));assert.equal(f.calls.length,1);
});
test('history includes only completed pairs in stored order, no foreign/failed/identity/memory',async()=>{
 const f=fixture(),s=selection('COMPLETED_HISTORY');f.c.turns.splice(1,0,completed('2'));
 const v=preview(f,s);assert.deepEqual(v.messages,[{role:'system',content:ANSWER_SYSTEM},{role:'user',content:'HISTORY_INPUT_MARKER_1'},{role:'assistant',content:'HISTORY_ANSWER_MARKER_1'},{role:'user',content:'HISTORY_INPUT_MARKER_2'},{role:'assistant',content:'HISTORY_ANSWER_MARKER_2'},{role:'user',content:req().input}]);
 approve(f,v,s);await send(f,v,s);assert.equal(f.calls[0].body,JSON.stringify({model:v.model,messages:v.messages}));
 for(const needle of forbidden)assert(!f.calls[0].body.includes(needle));
});
test('no default transport, no bare selection consent or lease can dispatch',async()=>{
 const g=createByokSessionGrants();assert.equal(g.setKey(a,'openai',key).code,'BYOK_KEY_SET');
 assert.notEqual(g.preview(a,selection(),req()).code,'BYOK_PREVIEW');
 notDispatched(await g.dispatch(a,{},selection(),req()));
 const f=fixture();f.g.grantConsent(a,selection());const {lease}=f.g.issue(a,selection());
 notDispatched(await f.g.dispatch(a,lease,selection(),req()));assert.equal(f.calls.length,0);
});
test('only direct OpenAI catalog exact selection accepted; no fallback, omissions, caller endpoint',()=>{
 const f=fixture();
 for(const p of ['openrouter','gemini','groq']){f.g.setKey(a,p,key);assert.notEqual(f.g.preview(a,selection('CURRENT_ONLY',p),req()).code,'BYOK_PREVIEW');}
 for(const s of [{...selection(),model:'other'},{...selection(),origin:'https://elsewhere.invalid'},{...selection(),endpoint:'https://elsewhere.invalid'},{...selection(),model:undefined},{...selection(),contextScope:'ALL'},null])assert.notEqual(f.g.preview(a,s,req()).code,'BYOK_PREVIEW');
 assert.equal(f.calls.length,0);
});
test('foreign scope, owner, forged principal and fake handles cannot approve, read or consume',async()=>{
 const f=fixture(),v=preview(f),count=f.reads.length;
 for(const p of foreign){assert.notEqual(f.g.preview(p,selection(),req()).code,'BYOK_PREVIEW');assert.notEqual(f.g.approvePreview(p,v.handle,selection(),req()).code,'BYOK_PREVIEW_APPROVED');notDispatched(await send(f,v,selection(),req(),p));}
 assert.equal(f.reads.length,count);notDispatched(await f.g.dispatch(a,{...v.handle},selection(),req()));
 approve(f,v);await send(f,v);assert.equal(f.calls.length,1);
});
test('old approval invalidated by changed current text, history, selection or conversation/turn',async()=>{
 for(const change of ['current','history','scope','model','conversation','turn']){
  const f=fixture(),s=selection('COMPLETED_HISTORY'),v=preview(f,s);approve(f,v,s);let r=req(),changed=s;
  if(change==='current'){r={...r,input:'changed'};f.c.turns.at(-1).input=r.input;}
  if(change==='history')f.c.turns[0].answer='changed';
  if(change==='scope')changed=selection();
  if(change==='model')changed={...s,model:'other'};
  if(change==='conversation')r={...r,conversationId:otherCid};
  if(change==='turn')r={...r,turnId:otherCid};
  notDispatched(await send(f,v,changed,r));assert.equal(f.calls.length,0);
  // Undo changes does not resurrect a consumed invalid approval.
  f.c.turns[0]=completed();f.c.turns.at(-1).input=req().input;notDispatched(await send(f,v,s));assert.equal(f.calls.length,0);
 }
});
test('change between preview and approval requires fresh preview; stale handle cannot revive',async()=>{
 const f=fixture(),v=preview(f);f.c.turns.at(-1).input='changed';
 assert.notEqual(f.g.approvePreview(a,v.handle,selection(),{...req(),input:'changed'}).code,'BYOK_PREVIEW_APPROVED');
 f.c.turns.at(-1).input=req().input;assert.notEqual(f.g.approvePreview(a,v.handle,selection(),req()).code,'BYOK_PREVIEW_APPROVED');notDispatched(await send(f,v));
 const next=preview(f);approve(f,next);await send(f,next);assert.equal(f.calls.length,1);
});
test('no approval or invalid preflight does not charge; 401 one simulated send, no retries',async()=>{
 const f=fixture({reply:()=>({status:401,body:key})}),v=preview(f);notDispatched(await send(f,v));assert.equal(f.calls.length,0);assert.equal(f.g.stats().rate.attempts,0);
 const next=preview(f);approve(f,next);const r=await send(f,next);
 assert.deepEqual(r,{code:'REMOTE_AUTH_FAILED',transmission:'SENT'});assert.equal(f.calls.length,1);assert.equal(f.g.stats().rate.attempts,1);noSecrets(r);notDispatched(await send(f,next));assert.equal(f.calls.length,1);
});
test('rotation/revoke/logout/disable/shutdown/expiry/generic grant invalidate staged approval',async()=>{
 for(const action of ['rotate','revoke','logout','disable','shutdown','expire','grant']){
  const f=fixture(),v=preview(f);approve(f,v);
  if(action==='rotate')f.g.setKey(a,'openai',rotated);else if(action==='revoke')f.g.revoke(a,'openai');else if(action==='expire')f.advance(60000);else if(action==='grant')f.g.grantConsent(a,selection());else f.g[action](a);
  notDispatched(await send(f,v));assert.equal(f.calls.length,0);
 }
});
test('deleted, cancelled, missing, malformed and excessive history do not dispatch or silently truncate',async()=>{
 for(const state of ['deleted','cancelled','wrongId','huge','count','getter']){
  const f=fixture(),s=selection('COMPLETED_HISTORY'),v=preview(f,s);approve(f,v,s);
  if(state==='deleted')f.records.delete(cid);
  if(state==='cancelled')f.c.turns.at(-1).state='CANCELLED';
  if(state==='wrongId')f.c.id=otherCid;
  if(state==='huge')f.c.turns.splice(0,0,...Array.from({length:6},(_,i)=>({...completed(String(i+10)),answer:'x'.repeat(12000)})));
  if(state==='count')f.c.turns.splice(0,0,...Array.from({length:32},(_,i)=>completed(String(i+10))));
  if(state==='getter')Object.defineProperty(f.c.turns[0],'answer',{get(){throw Error(key);}});
  notDispatched(await send(f,v,s));assert.equal(f.calls.length,0);
 }
});
test('caller accessors and extra input fields refused without invoking getter',()=>{
 const f=fixture();let invoked=0;const bad={...req()};Object.defineProperty(bad,'input',{enumerable:true,get(){invoked++;return req().input;}});
 for(const r of [bad,{...req(),memory:'LOCAL_MEMORY_MARKER'},null,{...req(),turnId:otherCid}])assert.notEqual(f.g.preview(a,selection(),r).code,'BYOK_PREVIEW');
 assert.equal(invoked,0);assert.equal(f.calls.length,0);
});
test('shared rate gate counts existing abstract admissions and wire attempts cumulatively',async()=>{
 const f=fixture();f.g.grantConsent(a,selection());for(let i=0;i<5;i++)assert.equal(f.g.claim(a,f.g.issue(a,selection()).lease).code,'BYOK_ADMITTED');
 const v=preview(f);approve(f,v);await send(f,v);const next=preview(f);approve(f,next);const r=await send(f,next);
 assert.deepEqual(r,{code:'REMOTE_RATE_LIMITED',retryAfterSeconds:60,transmission:'NOT_DISPATCHED'});assert.equal(f.calls.length,1);assert.equal(f.g.stats().rate.attempts,6);
});
test('late response after revoke is not returned; abort signal, no retry',async()=>{
 let resolve;const f=fixture({reply:()=>new Promise(r=>resolve=r)}),v=preview(f);approve(f,v);const pending=send(f,v);assert.equal(f.calls.length,1);
 f.g.revoke(a,'openai');assert.equal(f.signals[0].aborted,true);resolve({status:200,answer:'LATE_ANSWER_MARKER'});const out=await pending;
 assert.notEqual(out.code,'REMOTE_ANSWER');assert(!JSON.stringify(out).includes('LATE_ANSWER_MARKER'));assert.equal(f.calls.length,1);noSecrets(out);
});
test('wire throw/rejection/timeout are unknown, no retry or raw provider detail',async()=>{
 for(const reply of [()=>{throw Error(key);},()=>Promise.reject(Error(key)),()=>new Promise(()=>{})]){
  const f=fixture({reply,timeoutMs:10}),v=preview(f);approve(f,v);const out=await send(f,v);
  assert.equal(out.transmission,'UNKNOWN');assert.notEqual(out.code,'REMOTE_ANSWER');noSecrets(out);assert.equal(f.calls.length,1);assert(f.authCopies[0].every(x=>x===0));
  notDispatched(await send(f,v));assert.equal(f.calls.length,1);
 }
});
test('new approval invalidates prior approval even for identical projection; bounded handles',async()=>{
 const f=fixture(),one=preview(f),two=preview(f);assert.notEqual(f.g.preview(a,selection(),req()).code,'BYOK_PREVIEW');
 approve(f,one);const next=preview(f);approve(f,next);
 notDispatched(await send(f,one));notDispatched(await send(f,two));await send(f,next);assert.equal(f.calls.length,1);
});
test('response key canaries cannot escape through answer or errors',async()=>{
 for(const value of [key,Buffer.from(key).toString('base64'),Buffer.from(key).toString('hex'),createHash('sha256').update(key).digest('hex')]){
  const f=fixture({reply:()=>({status:200,answer:value})}),v=preview(f);approve(f,v);const out=await send(f,v);noSecrets(out);assert.notEqual(out.code,'REMOTE_ANSWER');assert.equal(f.calls.length,1);
 }
});
test('a different new preview revokes old consent before a new grant',async()=>{
 const f=fixture(),old=preview(f);approve(f,old);
 const next=preview(f,selection('COMPLETED_HISTORY'));
 notDispatched(await send(f,old));assert.equal(f.calls.length,0);
 approve(f,next,selection('COMPLETED_HISTORY'));await send(f,next,selection('COMPLETED_HISTORY'));assert.equal(f.calls.length,1);
});
test('deletion or changed content while capture pending cannot release late answer',async()=>{
 for(const action of ['deleted','changed']){
  let resolve;const f=fixture({reply:()=>new Promise(r=>resolve=r)}),v=preview(f);approve(f,v);const pending=send(f,v);
  if(action==='deleted')f.records.delete(cid);else f.c.turns.at(-1).input='changed';
  resolve({status:200,answer:'LATE_ANSWER_MARKER'});const out=await pending;assert.notEqual(out.code,'REMOTE_ANSWER');assert(!JSON.stringify(out).includes('LATE_ANSWER_MARKER'));assert.equal(out.transmission,'SENT');
 }
});
test('expired or consumed approval clears projected consent status, cannot issue plain lease',async()=>{
 for(const action of ['expiry','mismatch','rate','unapproved']){
  const f=fixture();if(action==='rate'){f.g.grantConsent(a,selection());for(let i=0;i<6;i++)f.g.claim(a,f.g.issue(a,selection()).lease);}
  const v=preview(f);if(action!=='unapproved')approve(f,v);
  assert.notEqual(f.g.issue(a,selection()).code,'BYOK_LEASE_ISSUED');
  if(action==='expiry'){f.advance(60000);assert.equal(f.g.status(a,'openai').consentActive,false);}
  else if(action==='mismatch')notDispatched(await send(f,v,selection('COMPLETED_HISTORY')));
  else notDispatched(await send(f,v));
  assert.equal(f.g.status(a,'openai').consentActive,false);assert.equal(f.calls.length,0);
 }
});
test('interim HTTP status is not evidence of completed dispatch; malformed response is unknown',async()=>{
 for(const reply of [()=>({status:100}),()=>({status:199}),()=>({status:'401'}),()=>({get status(){throw Error(key);}})]){
  const f=fixture({reply}),v=preview(f);approve(f,v);const out=await send(f,v);assert.equal(out.transmission,'UNKNOWN');assert.equal(f.calls.length,1);noSecrets(out);
 }
});
test('current-only projection remains independent of unselected old conversation data',async()=>{
 const f=fixture();f.c.turns=Array(4097).fill(null);f.c.turns.push({id:tid,state:'PENDING',input:req().input,answer:null});
 const v=preview(f);approve(f,v);const out=await send(f,v);assert.equal(out.code,'REMOTE_ANSWER');
 assert.equal(f.calls[0].body,JSON.stringify({model:v.model,messages:v.messages}));
});
test('key material deliberately reflected into current input cannot enter preview or wire',()=>{
 const f=fixture();f.c.turns.at(-1).input=key;const out=f.g.preview(a,selection(),{...req(),input:key});
 assert.notEqual(out.code,'BYOK_PREVIEW');noSecrets(out);assert.equal(f.calls.length,0);
});
test('an uncooperative timed-out primitive holds its slot only until it settles; no automatic retry',async()=>{
 let resolve;const f=fixture({reply:()=>new Promise(r=>resolve=r),timeoutMs:10}),v=preview(f);approve(f,v);
 assert.equal((await send(f,v)).transmission,'UNKNOWN');assert.equal(f.signals[0].aborted,true);
 const next=preview(f);approve(f,next);assert.deepEqual(await send(f,next),{code:'REMOTE_BUSY',transmission:'NOT_DISPATCHED'});assert.equal(f.calls.length,1);
 resolve({status:200,answer:'late'});await new Promise(r=>setImmediate(r));
 const third=preview(f);approve(f,third);const pending=send(f,third);assert.equal(f.calls.length,2);resolve({status:200,answer:'fresh'});assert.equal((await pending).answer,'fresh');
});
test('wire responses cannot supply tool calls or redirects, never retry/fallback',async()=>{
 for(const reply of [()=>({status:200,answer:'looks valid',tool_calls:[{}]}),()=>({status:302,location:'https://elsewhere.invalid'})]){
  const f=fixture({reply}),v=preview(f);approve(f,v);const out=await send(f,v);
  assert.deepEqual(out,{code:'REMOTE_PROVIDER_FAILED',transmission:'SENT'});assert.equal(f.calls.length,1);
 }
});
test('synchronous abort listener rekey cannot leave a displaced owned secret unwiped',async t=>{
 let f,resolve;const third='SYNTHETIC_THIRD_KEY_0123456789',allocated=[],from=Buffer.from;
 t.mock.method(Buffer,'from',function(value,...args){const b=from.call(this,value,...args);if([key,rotated,third].includes(value))allocated.push(b);return b;});
 f=fixture({reply:packet=>new Promise(r=>{resolve=r;packet.signal.addEventListener('abort',()=>f.g.setKey(a,'openai',third),{once:true});})});
 const v=preview(f);approve(f,v);const pending=send(f,v);f.g.setKey(a,'openai',rotated);resolve({status:200,answer:'late'});await pending;
 // Exactly one owned key buffer survives the reentrant explicit replacement.
 assert.equal(allocated.filter(b=>b.some(x=>x!==0)).length,1);
 f.g.shutdown();assert(allocated.every(b=>b.every(x=>x===0)));
});
for(const engine of ['json','sqlite']){
 test(engine+' real scoped readOwn: exact selected chat, no persistence write by dispatch',{skip:process.platform!=='linux'},async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {acquireMaintenanceLock}=require('../../../../../src/infrastructure/backup/maintenance-lock');
  const {openConversationStore}=require('../../../../../src/infrastructure/persistence/conversations/conversation-store');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-byok-projection-'));
  let lock,store,g;
  try{
   lock=acquireMaintenanceLock({repoRoot:root});store=openConversationStore({engine,repoRoot:root,maintenanceLock:lock});
   const complete=(p,input,answer)=>{const r=store.createAndReserve(p,store.issueCreate(p).ticket,input);store.commitTurn(p,{conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration,answer});return r;};
   const other=complete(foreign[0],'OTHER_CHAT_MARKER','OTHER_CHAT_ANSWER'),another=complete(a,'OTHER_CHAT_MARKER','OTHER_CHAT_ANSWER');
   const first=complete(a,'HISTORY_INPUT_MARKER_1','HISTORY_ANSWER_MARKER_1');
   const current=store.appendAndReserve(a,store.issueAppend(a,first.conversationId).ticket,req().input);
   const selectedReq={conversationId:current.conversationId,turnId:current.turnId,input:req().input};
   const before=[store.readOwn(a,current.conversationId),store.readOwn(a,another.conversationId),store.readOwn(foreign[0],other.conversationId)],calls=[];
   g=createByokSessionGrants({store,wire:p=>{calls.push(p.body);return {status:200,answer:'capture'};}});
   g.setKey(a,'openai',key);g.setKey(foreign[0],'openai',key);
   const s=selection('COMPLETED_HISTORY');assert.notEqual(g.preview(foreign[0],s,selectedReq).code,'BYOK_PREVIEW');
   const v=g.preview(a,s,selectedReq);assert.equal(v.code,'BYOK_PREVIEW');assert.equal(g.approvePreview(a,v.handle,s,selectedReq).code,'BYOK_PREVIEW_APPROVED');
   assert.equal((await g.dispatch(a,v.handle,s,selectedReq)).code,'REMOTE_ANSWER');assert.equal(calls.length,1);
   assert.equal(calls[0],JSON.stringify({model:v.model,messages:[{role:'system',content:ANSWER_SYSTEM},{role:'user',content:'HISTORY_INPUT_MARKER_1'},{role:'assistant',content:'HISTORY_ANSWER_MARKER_1'},{role:'user',content:req().input}]}));
   assert.deepEqual([store.readOwn(a,current.conversationId),store.readOwn(a,another.conversationId),store.readOwn(foreign[0],other.conversationId)],before);
   assert.equal(store.lookupOwnRequest(a,current.conversationId,current.requestId).state,'PENDING');
  }finally{g?.shutdown();store?.close();lock?.release();fs.rmSync(root,{recursive:true,force:true});}
 });
}
test('synchronous primitive exceeding response deadline cannot return a late answer',async()=>{
 const f=fixture({timeoutMs:5,reply:()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);return {status:200,answer:'LATE_ANSWER_MARKER'};}}),v=preview(f);
 approve(f,v);const out=await send(f,v);
 assert.equal(out.transmission,'SENT');assert.notEqual(out.code,'REMOTE_ANSWER');assert(!JSON.stringify(out).includes('LATE_ANSWER_MARKER'));assert.equal(f.calls.length,1);
});
