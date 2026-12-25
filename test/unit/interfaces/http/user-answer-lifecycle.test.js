'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{once}=require('node:events');
const {createOwnerServer}=require('../../../../server');
const createServer=require('../../../../src/interfaces/http/server');
const {acquireMaintenanceLock}=require('../../../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../../../src/infrastructure/persistence/conversations/conversation-store');
const {createPersistencePrincipal}=require('../../../../src/core/security/persistence-principal');
const base='/api/v1/user/chat';
const password='Synthetic-User-Pass-9X!';
const ownerPassword='Synthetic-Owner-Pass-8Z!';
const cookie=r=>r.headers.get('set-cookie').split(';',1)[0];
const fixtureReq=header=>({headers:{cookie:header}});
function lifecycleOrBaseline(){
 // On base the real synchronous logout hook and lifecycle are absent.
 // For RED, the resolver becomes unauthenticated at exactly the same
 // adapter callback boundary, demonstrating actual late durable writes.
 const modulePath=path.resolve(__dirname,'../../../../src/core/answer-only/user-chat-lifecycle.js');
 return fs.existsSync(modulePath)?require(modulePath).createUserChatLifecycle({tenantId:'local'}):null;
}
async function withRuntime(engine,fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-chat-lifecycle-'));let store,lock,server;
 const lifecycle=lifecycleOrBaseline();
 let fallbackRevoked=false,wrapped,activeResponse;
 try{
  lock=acquireMaintenanceLock({repoRoot:root});
  store=openConversationStore({repoRoot:root,engine,maintenanceLock:lock,schemaVersion:3});
  const website=createOwnerServer({dataDir:path.join(root,'.orient-data'),bootstrapPassword:ownerPassword,
   earlyUserSessionRevocation:true,userChatLifecycle:lifecycle,log:()=>{}});
  const resolver=req=>fallbackRevoked?null:website.resolveUserSession(req);
  const logout=header=>{if(typeof website.logoutUserSession==='function')website.logoutUserSession(fixtureReq(header));else fallbackRevoked=true;};
  server=createServer({memoryRoutes:{},agentRoutes:{},websiteHandler:website.handler,
   ownerAuth:{enabled:true,authenticate:()=>null,status:()=>({passwordChangeRequired:false})},
   userSessionResolver:resolver,answerOnlySessionEnabled:true,tenantId:'local',userChatLifecycle:lifecycle,
   userAnswerStoreAccess:()=>wrapped??store});
  server.prependListener('request',(req,res)=>{if(req.url===base+'/turns')activeResponse=res;});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(route,body,headers={})=>fetch(origin+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(body),redirect:'manual'});
  const get=(route,headers={})=>fetch(origin+route,{headers,redirect:'manual'});
  assert.equal((await post('/api/auth/register',{username:'LifecycleUser',password})).status,201);
  const userCookie=cookie(await post('/api/auth/login',{username:'LifecycleUser',password}));
  const session=website.resolveUserSession(fixtureReq(userCookie));
  const principal=createPersistencePrincipal({tenantId:'local',role:'user',userId:session.userId,sessionId:session.sessionId});
  const data=await (await get(base+'/session',{Cookie:userCookie})).json();
  const headers={Cookie:userCookie,'X-Orient-CSRF':data.csrfToken,'X-Orient-User-Chat-Session':data.sessionTag};
  const init=await post(base+'/initialize',{},headers);assert.equal(init.status,200);
  headers['X-Orient-User-Chat-Init']=(await init.json()).initTag;
  const issued=await post(base+'/tickets',{kind:'create'},headers);assert.equal(issued.status,200);
  const ticket=await issued.json();
  await fn({root,lifecycle,website,logout:()=>logout(userCookie),principal,store,ticket,
   submit:()=>post(base+'/turns',{kind:'create',ticket:ticket.ticket,input:'احجز فندق'},headers),
   disconnect:()=>activeResponse.destroy(),
   wrap:s=>{wrapped=s;}});
 }finally{lifecycle?.stopAll();if(server)await new Promise(r=>server.close(r));store?.close();lock?.release();fs.rmSync(root,{recursive:true,force:true});}
}
function adapter(engine){return engine==='json'?require('../../../../src/infrastructure/persistence/conversations/private-json').JsonConversationAdapter:require('../../../../src/infrastructure/persistence/conversations/sqlite-adapter');}
for(const engine of ['json','sqlite']){
 test(engine+' flag1 logout at actual transaction callback prevents static reply and all persistence',{skip:process.platform!=='linux'},()=>withRuntime(engine,async ctx=>{
  const A=adapter(engine),original=A.prototype.transact;let cuts=0;
  A.prototype.transact=function(scope,operation){return original.call(this,scope,(...args)=>{cuts++;ctx.logout();return operation(...args);});};
  let out;try{out=await ctx.submit();}finally{A.prototype.transact=original;}
  assert.equal(cuts,1);
  assert.equal(ctx.store.lookupOwnRequest(ctx.principal,ctx.ticket.conversationId,ctx.ticket.requestId).state,'UNKNOWN','revoked turn was durably written');
  assert.equal(ctx.store.exportOwn(ctx.principal).conversations.length,0);
  const answer=require('../../../../src/core/answer-only/classifier-contract').staticReply('ACTION','احجز فندق');
  for(const entry of fs.readdirSync(ctx.root,{recursive:true,withFileTypes:true}))if(entry.isFile()){
   const bytes=fs.readFileSync(path.join(entry.parentPath,entry.name));assert.ok(!bytes.includes(Buffer.from(answer)),'revoked reply persisted to disk');
  }
  assert.equal(out.status,401);assert.equal(Object.hasOwn(await out.json(),'answer'),false);
 }));
 test(engine+' flag1 expiry at actual transaction callback prevents turn even with timer delayed',{skip:process.platform!=='linux'},()=>withRuntime(engine,async ctx=>{
  const A=adapter(engine),original=A.prototype.transact,now=Date.now;let cuts=0;
  A.prototype.transact=function(scope,operation){return original.call(this,scope,(...args)=>{cuts++;Date.now=()=>now()+9*60*60*1000;return operation(...args);});};
  let out;try{out=await ctx.submit();}finally{A.prototype.transact=original;Date.now=now;}
  assert.equal(cuts,1);assert.equal(ctx.store.lookupOwnRequest(ctx.principal,ctx.ticket.conversationId,ctx.ticket.requestId).state,'UNKNOWN');
  assert.equal(out.status,401);assert.equal(Object.hasOwn(await out.json(),'answer'),false);
 }));
 test(engine+' flag1 observed socket destruction before transition prevents durable turn',{skip:process.platform!=='linux'},()=>withRuntime(engine,async ctx=>{
  const A=adapter(engine),original=A.prototype.transact;let cuts=0;
  A.prototype.transact=function(scope,operation){return original.call(this,scope,(...args)=>{cuts++;ctx.disconnect();return operation(...args);});};
  try{await assert.rejects(ctx.submit());}finally{A.prototype.transact=original;}
  assert.equal(cuts,1);assert.equal(ctx.store.lookupOwnRequest(ctx.principal,ctx.ticket.conversationId,ctx.ticket.requestId).state,'UNKNOWN');
 }));
 test(engine+' flag1 stopAll at transaction boundary fences durable turn',{skip:process.platform!=='linux'},()=>withRuntime(engine,async ctx=>{
  const A=adapter(engine),original=A.prototype.transact;let cuts=0;
  A.prototype.transact=function(scope,operation){return original.call(this,scope,(...args)=>{cuts++;ctx.lifecycle?.stopAll();return operation(...args);});};
  let out;try{out=await ctx.submit();}finally{A.prototype.transact=original;}
  assert.equal(cuts,1);assert.equal(ctx.store.lookupOwnRequest(ctx.principal,ctx.ticket.conversationId,ctx.ticket.requestId).state,'UNKNOWN');
  assert.equal(out.status,401);assert.equal(Object.hasOwn(await out.json(),'answer'),false);
 }));
 test(engine+' flag1 logout after durable transition but before HTTP send suppresses answer without replay',{skip:process.platform!=='linux'},()=>withRuntime(engine,async ctx=>{
  let calls=0;
  ctx.wrap({...ctx.store,recordLocalStaticReply(...args){calls++;const result=ctx.store.recordLocalStaticReply(...args);queueMicrotask(ctx.logout);return result;}});
  const out=await ctx.submit();assert.equal(calls,1);
  assert.equal(ctx.store.lookupOwnRequest(ctx.principal,ctx.ticket.conversationId,ctx.ticket.requestId).state,'COMPLETED');
  assert.equal(out.status,401);assert.equal(Object.hasOwn(await out.json(),'answer'),false);
 }));
}

const {createUserChatLifecycle,isChatLeaseCurrent}=require('../../../../src/core/answer-only/user-chat-lifecycle');
function defer(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
const issuedPrincipal=s=>createPersistencePrincipal({tenantId:'local',userId:s.userId,sessionId:s.sessionId,role:'user'});
async function withWebsite(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-hook-lifecycle-')),lifecycle=createUserChatLifecycle({tenantId:'local'}), pairing=defer(),entered=defer();
 let website;
 try{
  website=createOwnerServer({dataDir:root,bootstrapPassword:ownerPassword,earlyUserSessionRevocation:true,userChatLifecycle:lifecycle,
   onUserPairingRevoked:userId=>{entered.resolve(userId);return pairing.promise;},log:()=>{}});
  website.server.listen(0,'127.0.0.1');await once(website.server,'listening');
  const origin='http://127.0.0.1:'+website.server.address().port;
  const req=(route,body,header,method='POST')=>fetch(origin+route,{method,headers:{Origin:origin,'Content-Type':'application/json',...(header?{Cookie:header}:{})},body:JSON.stringify(body)});
  const register=async username=>{assert.equal((await req('/api/auth/register',{username,password})).status,201);return cookie(await req('/api/auth/login',{username,password}));};
  const a=await register('LifecycleA'),b=await register('LifecycleB'),second=cookie(await req('/api/auth/login',{username:'LifecycleA',password}));
  const lease=header=>{const s=website.resolveUserSession(fixtureReq(header));assert.ok(s);const principal=issuedPrincipal(s);return {principal,lease:lifecycle.acquire(principal,s.expiresAt,new AbortController().signal)};};
  const aa=lease(a),ab=lease(second),bb=lease(b);assert.ok(aa.lease&&ab.lease&&bb.lease);
  const ownerLogin=await req('/api/owner/login',{username:'Admin',password:ownerPassword});
  const newOwner='Synthetic-Owner-Rotated-7Z!';
  const owner=cookie(await req('/api/owner/password',{password:newOwner,confirmPassword:newOwner},cookie(ownerLogin)));
  await fn({website,lifecycle,pairing,entered,req,a,b,second,aa,ab,bb,owner,lease});
 }finally{pairing.resolve();lifecycle.stopAll();if(website)await new Promise(r=>website.server.close(r));fs.rmSync(root,{recursive:true,force:true});}
}
for(const operation of ['rotate','disable-post','disable-patch']){
 test('flag1 actual '+operation+' fences old sessions before asynchronous pairing cleanup',()=>withWebsite(async f=>{
  const id=f.aa.principal.userId,newPassword='Synthetic-New-Pass-8Z!';
  const change=operation==='rotate'?f.req('/api/auth/password',{currentPassword:password,password:newPassword,confirmPassword:newPassword},f.a):
   operation==='disable-post'?f.req('/api/owner/users/'+id+'/status',{disabled:true},f.owner):
    f.req('/api/owner/users/'+id,{disabled:true},f.owner,'PATCH');
  assert.equal(await f.entered.promise,id);
  assert.equal(isChatLeaseCurrent(f.aa.lease),false);
  assert.equal(isChatLeaseCurrent(f.ab.lease),false);
  assert.equal(f.aa.lease.signal.aborted,true);
  assert.equal(f.ab.lease.signal.aborted,true);
  assert.equal(isChatLeaseCurrent(f.bb.lease),true);
  assert.equal(f.website.resolveUserSession(fixtureReq(f.a)),null);
  assert.equal(f.website.resolveUserSession(fixtureReq(f.second)),null);
  f.pairing.resolve();const res=await change;assert.equal(res.status,200);
  if(operation==='rotate'){
   const replacement=f.lease(cookie(res));assert.equal(isChatLeaseCurrent(replacement.lease),true);
   f.lifecycle.revokeSession(id,f.aa.principal.sessionId);assert.equal(isChatLeaseCurrent(replacement.lease),true);
  }
 }));
}
test('flag1 actual HTTP logout fences exact session, leaves second session and other account live',()=>withWebsite(async f=>{
 const res=await f.req('/api/auth/logout',{},f.a);assert.equal(res.status,200);
 assert.equal(f.aa.lease.signal.aborted,true);assert.equal(isChatLeaseCurrent(f.ab.lease),true);assert.equal(isChatLeaseCurrent(f.bb.lease),true);
 assert.equal(f.website.resolveUserSession(fixtureReq(f.a)),null);
}));
test('flag1 uncertain account persist blocks chat authority until restart, no pairing cleanup',()=>withWebsite(async f=>{
 const rename=fs.renameSync;
 fs.renameSync=function(from,to){if(path.basename(to)==='users.json'){rename.call(this,from,to);throw new Error('synthetic post-rename uncertainty');}return rename.apply(this,arguments);};
 let result;try{result=await f.req('/api/auth/password',{currentPassword:password,password:'Synthetic-New-Pass-8Z!',confirmPassword:'Synthetic-New-Pass-8Z!'},f.a);}
 finally{fs.renameSync=rename;}
 assert.equal(result.status,500);assert.equal(isChatLeaseCurrent(f.aa.lease),false);assert.equal(isChatLeaseCurrent(f.ab.lease),false);
 assert.equal(isChatLeaseCurrent(f.bb.lease),true);
 const old=f.website.resolveUserSession(fixtureReq(f.a));assert.ok(old);
 assert.equal(f.lifecycle.acquire(issuedPrincipal(old),old.expiresAt,new AbortController().signal),null);
}));
test('flag1 stopAll marks every lease invalid before abort listeners can reacquire',()=>withWebsite(async f=>{
 let reentrant;
 f.aa.lease.signal.addEventListener('abort',()=>{const s=f.website.resolveUserSession(fixtureReq(f.a));reentrant=f.lifecycle.acquire(issuedPrincipal(s),s.expiresAt,new AbortController().signal);});
 f.lifecycle.stopAll();
 assert.equal(reentrant,null);assert.equal(isChatLeaseCurrent(f.aa.lease),false);assert.equal(isChatLeaseCurrent(f.ab.lease),false);assert.equal(isChatLeaseCurrent(f.bb.lease),false);
}));

test('model seam refuses expired lease between local verification and first text wire, no actual model',{skip:process.platform!=='linux'},async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-chat-lease-wire-'));
 const lifecycle=createUserChatLifecycle({tenantId:'local'}),lock=acquireMaintenanceLock({repoRoot:root});
 let s;const now=Date.now;try{
  s=openConversationStore({repoRoot:root,engine:'json',maintenanceLock:lock,schemaVersion:3});
  const p=createPersistencePrincipal({tenantId:'local',userId:'a',sessionId:'s',role:'user'});
  const lease=lifecycle.acquire(p,now()+60000,new AbortController().signal);
  let tagsCalls=0,chatCalls=0;
  const model='synthetic:fixture',digest='a'.repeat(64),tags={models:[{name:model,model,digest}]};
  const {createLocalTextGuard}=require('../../../../src/core/answer-only/local-text-guard');
  const guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,transport:{
   tags:async()=>{if(++tagsCalls===2)Date.now=()=>now()+61000;return tags;},
   chat:async()=>{chatCalls++;throw Error('must not dispatch');}
  }});
  const {createAnswerOnlyCoordinator}=require('../../../../src/core/answer-only/coordinator');
  const co=createAnswerOnlyCoordinator({store:s,guard}),issued=s.issueCreate(p);
  const out=await co.submit(p,{kind:'create',ticket:issued.ticket,input:'synthetic input'},lease.signal,lease);
  assert.equal(out.state,'CANCELLED');assert.equal(tagsCalls,2);assert.equal(chatCalls,0);
  Date.now=now;
  assert.equal(s.lookupOwnRequest(p,issued.conversationId,issued.requestId).state,'CANCELLED');
  assert.equal(Object.hasOwn(out,'answer'),false);
 }finally{Date.now=now;lifecycle.stopAll();s?.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}
});
test('session issuer rejects foreign/fake/released lease and forbids reentrant reacquire during revocation',()=>{
 const lifecycle=createUserChatLifecycle({tenantId:'local'}),p=createPersistencePrincipal({tenantId:'local',userId:'a',sessionId:'s',role:'user'});
 const other=createPersistencePrincipal({tenantId:'local',userId:'a',sessionId:'other',role:'user'}),ac=new AbortController(),expiry=Date.now()+60000;
 const old=lifecycle.acquire(p,expiry,ac.signal),next=lifecycle.acquire(other,expiry,ac.signal);
 assert.ok(isChatLeaseCurrent(old,p));assert.equal(isChatLeaseCurrent(old,other),false);assert.equal(isChatLeaseCurrent({...old},p),false);
 let attempted=null;
 old.signal.addEventListener('abort',()=>{lifecycle.revokeSession('a','s');attempted=lifecycle.acquire(p,expiry,ac.signal);});
 lifecycle.revokeSession('a','s');assert.equal(attempted,null);assert.equal(isChatLeaseCurrent(old,p),false);assert.equal(isChatLeaseCurrent(next,other),true);
 lifecycle.release(next);assert.equal(isChatLeaseCurrent(next,other),false);
 lifecycle.stopAll();
});
