'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const http=require('node:http'),{once}=require('node:events');
const createServer=require('../../../../src/interfaces/http/server');
const {assertPersistencePrincipal}=require('../../../../src/core/security/persistence-principal');
const BASE='/api/v1/user/chat',SESSION=BASE+'/session';
const tokens={a:'a'.repeat(43),b:'b'.repeat(43)},csrf={a:'c'.repeat(43),b:'d'.repeat(43)};
const cookie=i=>'orient_user_session='+tokens[i],owner='orient_owner_session=synthetic-owner';
const unknown=BASE+'/not-implemented';
function authFixture(){
 const stats={user:0,owner:0,downstream:0},active=new Set(['a','b']);
 const userSessionResolver=req=>{
  stats.user++;
  const raw=req.headers.cookie||'';
  const i=Object.keys(tokens).find(k=>raw.includes(tokens[k])&&active.has(k));
  return i?{userId:'fixture-user-'+i,sessionId:'fixture-session-'+i,csrfToken:csrf[i],expiresAt:Date.now()+60000}:null;
 };
 const ownerAuth={enabled:true,authenticate:()=>{stats.owner++;return null;},status:()=>({passwordChangeRequired:false})};
 return {stats,active,userSessionResolver,ownerAuth};
}
async function start(t,options={}){
 const f=authFixture(),audit=[];
 const userChatLifecycle=options.userAnswerStoreAccess?require('../../../../src/core/answer-only/user-chat-lifecycle').createUserChatLifecycle({tenantId:'server-tenant'}):null;
 const server=createServer({memoryRoutes:{},agentRoutes:{tasks(_req,res){f.stats.downstream++;res.writeHead(200);res.end('{"items":[]}');}},
  ownerAuth:f.ownerAuth,userSessionResolver:f.userSessionResolver,callerScopedTaskReads:true,tenantId:'server-tenant',
  accessAudit:{record:e=>audit.push(e)},userChatLifecycle,...options});
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
 const addr=server.address(),origin='http://127.0.0.1:'+addr.port;
 const req=(path,c='',extra={},method='GET')=>fetch(origin+path,{method,redirect:'manual',headers:{Cookie:c,...extra}});
 return {...f,server,origin,req,audit};
}
test('flag off has no registered session handler: uniform 404 for all new namespace paths, zero auth, unchanged existing user route',async t=>{
 for(const options of [{},{answerOnlySessionEnabled:false}]){
  const f=await start(t,options),paths=[BASE,SESSION,unknown,BASE+'/lookup',BASE+'/turns',SESSION+'?userId=private-marker',BASE+'/unknown/SECRET_PATH'];
  let body;
  for(const path of paths)for(const method of ['GET','POST']){
   const r=await f.req(path,cookie('a'),{'User-Agent':'PRIVATE_UA_MARKER'},method);assert.equal(r.status,404,path);
   const b=await r.text();if(body===undefined)body=b;else assert.equal(b,body);
   assert.match(r.headers.get('cache-control'),/no-store/);
  }
  assert.deepEqual(f.stats,{user:0,owner:0,downstream:0});
  assert(f.audit.every(e=>!JSON.stringify(e).includes('PRIVATE_UA_MARKER')&&!JSON.stringify(e).includes('SECRET_PATH')));
  const before=await f.req('/user/chat/session',cookie('a'));assert.equal(before.status,200);assert.match((await before.json()).sessionTag,/^[a-f0-9]{64}$/);
  assert.equal((await f.req('/api/v1/tasks',cookie('a'),{},'POST')).status,401);
 }
});
test('enabled current session GET only: exact safe response, no owner or model/task handler, no fake lookup',async t=>{
 const f=await start(t,{answerOnlySessionEnabled:true});
 const ra=await f.req(SESSION,cookie('a')),rb=await f.req(SESSION,cookie('b'));
 assert.equal(ra.status,200);assert.equal(rb.status,200);
 const a=await ra.json(),b=await rb.json();
 assert.deepEqual(Object.keys(a).sort(),['answerReady','apiVersion','code','csrfToken','sessionTag','stage'].sort());
 assert.equal(a.apiVersion,1);assert.equal(a.code,'USER_CHAT_SESSION_OK');assert.equal(a.stage,'AUTH_ONLY');assert.equal(a.answerReady,false);
 assert.equal(a.csrfToken,csrf.a);assert.equal(b.csrfToken,csrf.b);assert.match(a.sessionTag,/^[a-f0-9]{64}$/);assert.notEqual(a.sessionTag,b.sessionTag);
 assert.equal((await (await f.req(SESSION,cookie('a'))).json()).sessionTag,a.sessionTag);
 assert.doesNotMatch(JSON.stringify(a),/fixture-user|fixture-session|server-tenant/);assert(!JSON.stringify(a).includes(tokens.a));
 for(const r of [ra,rb]){assert.match(r.headers.get('cache-control'),/no-store/);assert.equal(r.headers.get('access-control-allow-origin'),null);}
 assert.deepEqual(f.stats,{user:3,owner:0,downstream:0});
 const n=f.stats.user;
 for(const path of [BASE,unknown,BASE+'/lookup',BASE+'/turns'])assert.equal((await f.req(path,cookie('a'))).status,404);
 const nonGet=await f.req(SESSION,cookie('a'),{},'POST');assert.equal(nonGet.status,405);assert.equal(nonGet.headers.get('allow'),'GET');
 assert.equal(f.stats.user,n);assert.equal(f.stats.owner,0);assert.equal(f.stats.downstream,0);
});
test('ordinary-only, exact cookie, expired/inactive and mixed identity fail closed',async t=>{
 const f=await start(t,{answerOnlySessionEnabled:true});
 for(const c of ['',owner,cookie('a')+'; '+owner,cookie('a')+'; '+cookie('b'),cookie('a')+'TRAILER',cookie('a')+'; orient_owner_session=invalid','orient_user_session='+tokens.a.slice(0,42)]){
  assert.equal((await f.req(SESSION,c)).status,401,c);
 }
 assert.equal(f.stats.user,0);assert.equal(f.stats.owner,0);
 f.active.delete('a');assert.equal((await f.req(SESSION,cookie('a'))).status,401);
 assert.equal((await f.req(SESSION,cookie('b'))).status,200);
 assert.equal(f.stats.downstream,0);
});
test('local origin, host, forwarding, extra identity query fail before auth',async t=>{
 const f=await start(t,{answerOnlySessionEnabled:true});
 for(const headers of [{Origin:'https://evil.invalid'},{Origin:'null'},{'Sec-Fetch-Site':'cross-site'},{'Sec-Fetch-Site':'same-site'},{'X-Forwarded-Host':'127.0.0.1'}]){
  assert.equal((await f.req(SESSION,cookie('a'),headers)).status,403,JSON.stringify(headers));
 }
 const wrongHost=await rawRequest(f.origin,{method:'GET',chunks:[],headers:{Host:'evil.invalid:443',Cookie:cookie('a')}});assert.equal(wrongHost.status,403);
 assert.equal((await f.req(SESSION+'?userId=fixture-user-b',cookie('a'))).status,400);
 assert.deepEqual(f.stats,{user:0,owner:0,downstream:0});
 assert.equal((await f.req(SESSION,cookie('a'),{Origin:f.origin,'Sec-Fetch-Site':'same-origin'})).status,200);
});
function rawRequest(origin,{headers={},method='POST',path=SESSION,chunks=['{}'],afterFirst}={}){
 return new Promise((resolve,reject)=>{
  const q=http.request(origin+path,{method,headers},res=>{
   const b=[];res.on('data',c=>b.push(c));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(b).toString('utf8'),headers:res.headers}));
  });
  q.on('error',reject);
  (async()=>{try{if(chunks.length){q.write(chunks[0]);if(afterFirst)await afterFirst();for(const c of chunks.slice(1))q.write(c);}q.end();}catch(e){q.destroy(e);}})();
 });
}
async function guardHarness(t){
 const {createUserAnswerSessionGuard}=require('../../../../src/interfaces/http/routes/user-answer-session.routes');
 const f=authFixture(),guard=createUserAnswerSessionGuard({userSessionResolver:f.userSessionResolver,tenantId:'server-tenant'}),observed=[];
 let bodyStarted;const firstChunk=()=>new Promise(r=>bodyStarted=r);
 const server=http.createServer(async(req,res)=>{
  if(req.method==='GET'){
   const a=guard.authenticate(req);if(a.ok)assertPersistencePrincipal(a.principal);
   res.writeHead(a.ok?200:a.status,{'content-type':'application/json'});res.end(JSON.stringify(a.ok?{sessionTag:a.sessionTag,csrfToken:a.csrfToken}:{code:a.code}));return;
  }
  req.once('data',()=>bodyStarted?.());
  const result=await guard.verifyMutation(req);
  if(result.ok){const p=assertPersistencePrincipal(result.principal);observed.push({body:result.body,tenant:p.tenantId,user:p.userId,role:p.role,session:p.sessionId});}
  res.writeHead(result.ok?200:result.status,{'content-type':'application/json',Connection:'close'});res.end(JSON.stringify({code:result.ok?'OK':result.code}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
 const origin='http://127.0.0.1:'+server.address().port;
 const get=async i=>(await (await fetch(origin+SESSION,{headers:{Cookie:cookie(i)}})).json());
 const tags={a:await get('a'),b:await get('b')};
 const headers=(i='a')=>({Cookie:cookie(i),Origin:origin,'Content-Type':'application/json','X-Orient-CSRF':tags[i].csrfToken,'X-Orient-User-Chat-Session':tags[i].sessionTag});
 return {...f,server,origin,tags,headers,observed,firstChunk};
}
test('CSRF independent harness validates exact own tag and CSRF AFTER strict bounded chunked UTF8',async t=>{
 const f=await guardHarness(t),text='{"input":"مرحبا"}',bytes=Buffer.from(text,'utf8'),i=bytes.indexOf(0xd9)+1;
 const r=await rawRequest(f.origin,{headers:f.headers(),chunks:[bytes.subarray(0,i),bytes.subarray(i)]});assert.equal(r.status,200);
 assert.deepEqual(f.observed,[{body:text,tenant:'server-tenant',user:'fixture-user-a',role:'user',session:'fixture-session-a'}]);
 for(const bad of [{...f.headers(),'X-Orient-CSRF':csrf.b},{...f.headers(),'X-Orient-User-Chat-Session':f.tags.b.sessionTag},{...f.headers(),Origin:'https://elsewhere.invalid'},{...f.headers(),Cookie:cookie('b')}]){
  const q=await rawRequest(f.origin,{headers:bad});assert.ok(q.status===401||q.status===403);
 }
 assert.equal(f.observed.length,1);
});
test('CSRF harness reauthenticates after body arrival: revoke token before final chunk',async t=>{
 const f=await guardHarness(t),first=f.firstChunk(),prior=f.stats.user;
 const r=await rawRequest(f.origin,{headers:f.headers(),chunks:['{','}'],afterFirst:async()=>{await first;assert.equal(f.stats.user,prior,'must not authenticate before full body');f.active.delete('a');}});
 assert.equal(r.status,401);assert.equal(f.stats.user,prior+1);assert.equal(f.observed.length,0);
});
test('CSRF harness rejects oversize, malformed UTF8, absent origin and wrong content type before auth',async t=>{
 const f=await guardHarness(t),prior=f.stats.user;
 for(const q of [{headers:f.headers(),chunks:['x'.repeat(4097)]},{headers:f.headers(),chunks:[Buffer.from([0xc3,0x28])]},{headers:{...f.headers(),Origin:''}},{headers:{...f.headers(),'Content-Type':'text/plain'}}]){
  const r=await rawRequest(f.origin,q);assert.ok([400,403,413,415].includes(r.status),r.body);
 }
 assert.equal(f.stats.user,prior);assert.equal(f.observed.length,0);
});
test('flag is strict and unsupported or missing composition never creates the route',async t=>{
 for(const options of [{answerOnlySessionEnabled:'1'},{answerOnlySessionEnabled:true,ownerAuth:null},
  {answerOnlySessionEnabled:true,ownerAuth:{enabled:false}},{answerOnlySessionEnabled:true,userSessionResolver:null}]){
  const f=await start(t,options);assert.equal((await f.req(SESSION,cookie('a'))).status,404);assert.deepEqual(f.stats,{user:0,owner:0,downstream:0});
 }
});
test('HTTP GET with body or duplicate security headers cannot receive CSRF/session data',async t=>{
 const f=await start(t,{answerOnlySessionEnabled:true});
 const body=await rawRequest(f.origin,{method:'GET',chunks:['x'],headers:{Cookie:cookie('a'),'Content-Length':'1'}});assert.equal(body.status,400);
 // Node retains duplicate raw Origin lines, even when its normalized headers
 // only contain one value. Verify the route rejects before resolver.
 const dup=await rawRequest(f.origin,{method:'GET',chunks:[],headers:['Host',new URL(f.origin).host,'Cookie',cookie('a'),'Origin',f.origin,'Origin',f.origin]});
 assert.equal(dup.status,403);assert.deepEqual(f.stats,{user:0,owner:0,downstream:0});
});
test('normalized or absolute request-target is not the literal session endpoint',async t=>{
 const f=await start(t,{answerOnlySessionEnabled:true});
 for(const requestPath of ['http://elsewhere.invalid'+SESSION,BASE+'/x/../session']){
  const r=await new Promise((resolve,reject)=>{
   const q=http.request({hostname:'127.0.0.1',port:f.server.address().port,path:requestPath,headers:{Cookie:cookie('a')}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});q.on('error',reject);q.end();
  });
  assert.equal(r,400);
 }
 assert.equal(f.stats.user,0);
});
test('CSRF harness body deadline rejects an unfinished request before auth', {timeout:12000}, async t=>{
 const f=await guardHarness(t),prior=f.stats.user;
 const r=await new Promise((resolve,reject)=>{
  const q=http.request(f.origin+SESSION,{method:'POST',headers:f.headers()},res=>{const b=[];res.on('data',c=>b.push(c));res.on('end',()=>{q.destroy();resolve({status:res.statusCode,body:Buffer.concat(b).toString()});});});
  q.on('error',e=>reject(e));q.write('{'); // Never finish body; absolute deadline, not inactivity reset.
 });
 assert.equal(r.status,408);assert.equal(f.stats.user,prior);assert.equal(f.observed.length,0);
});

test('static answer route fails closed on an uncertain or invalid durable receipt, no guard override',async t=>{
 let calls=0,notReady=0,guardCalls=0;
 const store={
  reconcileOwn:p=>{assertPersistencePrincipal(p);},
  recordLocalNotReady(){notReady++;throw Error('unexpected path');},
  recordLocalStaticReply(p,kind,ticket,input,disposition){
   assertPersistencePrincipal(p);assert.equal(kind,'create');assert.equal(ticket,'fixture-ticket');
   assert.equal(input,'Book a hotel');assert.equal(disposition,'ACTION');calls++;
   if(calls===1)throw Error('SYNTHETIC_PRIVATE_BACKEND_ERROR');
   return {state:'COMPLETED',source:'REMOTE',failureCode:null,reserved:false,
    conversationId:'11111111-1111-4111-8111-111111111111',requestId:'22222222-2222-4222-8222-222222222222',
    turnId:'33333333-3333-4333-8333-333333333333',answer:'SYNTHETIC_UNVERIFIED_ANSWER'};
  }
 };
 const f=await start(t,{answerOnlySessionEnabled:true,userAnswerStoreAccess:()=>store,
  userAnswerGuard:{verify(){guardCalls++;return true;},complete(){guardCalls++;return 'injected';}},
  answerReady:true});
 const session=await (await f.req(SESSION,cookie('a'))).json();assert.equal(session.answerReady,false);
 const headers={Cookie:cookie('a'),Origin:f.origin,'Content-Type':'application/json',
  'X-Orient-CSRF':session.csrfToken,'X-Orient-User-Chat-Session':session.sessionTag};
 const post=(route,body)=>fetch(f.origin+BASE+route,{method:'POST',headers,body:JSON.stringify(body)});
 const init=await post('/initialize',{});assert.equal(init.status,200);
 const initialized=await init.json();assert.equal(initialized.answerReady,false);headers['X-Orient-User-Chat-Init']=initialized.initTag;
 for(let i=1;i<=2;i++){
  const response=await post('/turns',{kind:'create',ticket:'fixture-ticket',input:'Book a hotel'});
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{apiVersion:1,code:'ANSWER_RECEIPT_UNKNOWN',state:'INDETERMINATE'});
  assert.equal(calls,i,'no retry or fallback dispatch');
 }
 assert.equal(notReady,0);assert.equal(guardCalls,0);assert.equal(f.stats.downstream,0);assert.equal(f.stats.owner,0);
});
