'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {createPersistencePrincipal}=require('../../../../../src/core/security/persistence-principal');
const catalog=require('../../../../../src/core/model/provider-catalog');
const p=(userId='a',tenantId='tenant',sessionId='session-a',role='user')=>createPersistencePrincipal({tenantId,userId,sessionId,role});
const a=p(),b=p('b'),otherTenant=p('a','foreign'),otherSession=p('a','tenant','session-b'),owner=p('a','tenant','session-a','owner');
const select=(providerId='openai',contextScope='CURRENT_ONLY')=>{const c=catalog.get(providerId);return {providerId,model:c.defaultModel,origin:new URL(c.endpoint).origin,contextScope};};
const key='SYNTHETIC_ONLY_KEY_0123456789',second='SYNTHETIC_ROTATED_KEY_9876543210';
const fixture=()=>{let now=1000;const {createByokSessionGrants}=require('../../../../../src/core/answer-only/byok/session-grants');return {g:createByokSessionGrants({now:()=>now}),advance:n=>{now+=n;}};};
const code=(r,c)=>assert.equal(r.code,c);
function seed(g,principal=a,selection=select(),value=key){
 code(g.setKey(principal,selection.providerId,value),'BYOK_KEY_SET');
 code(g.grantConsent(principal,selection),'BYOK_CONSENT_GRANTED');
}
const issue=(g,principal=a,s=select())=>{const r=g.issue(principal,s);code(r,'BYOK_LEASE_ISSUED');assert.ok(r.lease);return r.lease;};
const notAdmitted=r=>assert.notEqual(r.code,'BYOK_ADMITTED');
test('key syntax bounded: exact ASCII allowlist, no trim or echo; invalid replacement leaves valid scope unchanged',()=>{
 const {g}=fixture();seed(g);const needles=['x'.repeat(15),'A'.repeat(513),' abcdefghijklmnop','abcdefghijklmnop ','abcdefghij\nklmnop','abcdefghijklmno\u00e9','abcdefghijklmno%','abcdefghijklmno\\','',null,42,{},'abcdefghijklmnop\u0000'];
 for(const value of needles){const r=g.setKey(a,'openai',value);code(r,'INVALID_PROVIDER_KEY');assert.deepEqual(Object.keys(r),['code']);}
 assert.deepEqual(g.status(a,'openai'),{code:'BYOK_STATUS',keyPresent:true,consentActive:true});
 code(g.setKey(a,'groq','A'.repeat(16)),'BYOK_KEY_SET');code(g.setKey(a,'groq','B'.repeat(512)),'BYOK_KEY_SET');
 code(g.setKey(a,'groq','aZ09._~+/=-abcdef'),'BYOK_KEY_SET');
 assert.notEqual(g.setKey(a,'unlisted',key).code,'BYOK_KEY_SET');
});
test('issued ordinary-user scope mandatory; no owner or forged principal and no foreign access/revoke',()=>{
 const {g}=fixture();seed(g);const lease=issue(g);
 for(const foreign of [b,otherTenant,otherSession,owner,{...a}]){
  assert.notEqual(g.issue(foreign,select()).code,'BYOK_LEASE_ISSUED');
  notAdmitted(g.claim(foreign,lease));
  if([b,otherTenant,otherSession].includes(foreign))assert.equal(g.status(foreign,'openai').keyPresent,false);
  else assert.notEqual(g.status(foreign,'openai').code,'BYOK_STATUS');
  g.revoke(foreign,'openai');
 }
 assert.equal(g.status(a,'openai').keyPresent,true);code(g.claim(a,lease),'BYOK_ADMITTED');
});
test('selection exact model/origin/provider/context only; no default, fallback, or implicit grant',()=>{
 const {g}=fixture();code(g.setKey(a,'openai',key),'BYOK_KEY_SET');
 assert.notEqual(g.issue(a,select()).code,'BYOK_LEASE_ISSUED');
 for(const bad of [{...select(),model:'other'},{...select(),origin:'https://evil.invalid'},{...select(),origin:select().origin+'/'},{...select(),contextScope:'ALL_USERS'},{...select(),model:undefined},{...select(),endpoint:'https://evil.invalid'},{...select(),providerId:'groq'}]){
  assert.notEqual(g.grantConsent(a,bad).code,'BYOK_CONSENT_GRANTED');assert.notEqual(g.issue(a,bad).code,'BYOK_LEASE_ISSUED');
 }
 code(g.grantConsent(a,select()),'BYOK_CONSENT_GRANTED');
 assert.notEqual(g.issue(a,select('openai','COMPLETED_HISTORY')).code,'BYOK_LEASE_ISSUED');
 assert.notEqual(g.issue(a,select('groq')).code,'BYOK_LEASE_ISSUED');
 const old=issue(g);code(g.grantConsent(a,select('openai','COMPLETED_HISTORY')),'BYOK_CONSENT_GRANTED');notAdmitted(g.claim(a,old));
 code(g.claim(a,issue(g,a,select('openai','COMPLETED_HISTORY'))),'BYOK_ADMITTED');
});
test('opaque one-use immutable lease, forged clone rejected, same session newly issued principal accepted',()=>{
 const {g}=fixture();seed(g);const lease=issue(g);
 assert.equal(Object.isFrozen(lease),true);assert.deepEqual(Object.keys(lease),[]);assert.equal(JSON.stringify(lease),'{}');
 notAdmitted(g.claim(a,{}));notAdmitted(g.claim(a,{...lease}));
 const out=g.claim(p(),lease);code(out,'BYOK_ADMITTED');assert.deepEqual(Object.keys(out),['code']);
 notAdmitted(g.claim(a,lease));
});
test('rotate key/grant and revoke invalidate stale leases; no regrant resurrection',()=>{
 const {g}=fixture();seed(g);const old=issue(g);
 code(g.setKey(a,'openai',second),'BYOK_KEY_SET');assert.equal(g.status(a,'openai').consentActive,false);notAdmitted(g.claim(a,old));
 code(g.grantConsent(a,select()),'BYOK_CONSENT_GRANTED');const next=issue(g);
 code(g.revoke(a,'openai'),'BYOK_REVOKED');notAdmitted(g.claim(a,next));assert.equal(g.status(a,'openai').keyPresent,false);
 seed(g);notAdmitted(g.claim(a,old));notAdmitted(g.claim(a,next));code(g.claim(a,issue(g)),'BYOK_ADMITTED');
});
test('logout invalidates exact session across providers, disable fences all user sessions; no cross-user or tenant wipe',()=>{
 const {g}=fixture();seed(g,a);seed(g,a,select('groq'));seed(g,otherSession);seed(g,b);seed(g,otherTenant);
 const one=issue(g),two=issue(g,a,select('groq')),three=issue(g,otherSession);
 code(g.logout(a),'BYOK_LOGGED_OUT');notAdmitted(g.claim(a,one));notAdmitted(g.claim(a,two));
 assert.notEqual(g.setKey(a,'openai',key).code,'BYOK_KEY_SET');assert.equal(g.status(otherSession,'openai').keyPresent,true);
 code(g.disable(otherSession),'BYOK_DISABLED');notAdmitted(g.claim(otherSession,three));
 assert.notEqual(g.setKey(p('a','tenant','new-session'),'openai',key).code,'BYOK_KEY_SET');
 assert.equal(g.status(b,'openai').keyPresent,true);assert.equal(g.status(otherTenant,'openai').keyPresent,true);
});
test('shutdown wipes owned buffers and closes all admission, rotation/revoke zero previous owned buffer',t=>{
 const {g}=fixture(),allocated=[];const from=Buffer.from;
 t.mock.method(Buffer,'from',function(value,...args){const r=from.call(this,value,...args);if(value===key||value===second)allocated.push(r);return r;});
 seed(g);const one=allocated.at(-1);assert.ok(one?.some(x=>x!==0));
 code(g.setKey(a,'openai',second),'BYOK_KEY_SET');assert.ok(one.every(x=>x===0));
 const two=allocated.at(-1);code(g.revoke(a,'openai'),'BYOK_REVOKED');assert.ok(two.every(x=>x===0));
 seed(g);const three=allocated.at(-1),lease=issue(g);code(g.shutdown(),'BYOK_CLOSED');assert.ok(three.every(x=>x===0));
 notAdmitted(g.claim(a,lease));assert.notEqual(g.setKey(a,'openai',key).code,'BYOK_KEY_SET');assert.equal(g.stats().entries,0);
});
test('lease expiry and pending caps bounded, repeated rejected claims do not allocate',()=>{
 const {g,advance}=fixture();seed(g);const one=issue(g),two=issue(g);
 assert.notEqual(g.issue(a,select()).code,'BYOK_LEASE_ISSUED');assert.equal(g.stats().pendingLeases,2);
 advance(60001);notAdmitted(g.claim(a,one));notAdmitted(g.claim(a,two));const fresh=issue(g);code(g.claim(a,fresh),'BYOK_ADMITTED');assert.equal(g.stats().pendingLeases,0);
});
test('bounded key-entry registry and pending leases, no eviction of existing valid scope',()=>{
 const {g}=fixture();for(let i=0;i<256;i++){const q=p('u-'+i);seed(g,q);issue(g,q);}
 assert.equal(g.stats().entries,256);assert.equal(g.stats().pendingLeases,256);
 assert.notEqual(g.setKey(p('overflow'),'openai',key).code,'BYOK_KEY_SET');
 assert.notEqual(g.issue(p('u-0'),select()).code,'BYOK_LEASE_ISSUED');
 assert.equal(g.status(p('u-0'),'openai').keyPresent,true);
});
test('revocation tombstones bounded fail closed rather than re-enable old session',()=>{
 const {g}=fixture();for(let i=0;i<256;i++)code(g.logout(p('u-'+i)),'BYOK_LOGGED_OUT');
 g.logout(p('overflow'));assert.equal(g.stats().closed,true);
 assert.notEqual(g.setKey(p('u-0'),'openai',key).code,'BYOK_KEY_SET');
});
function canaryEncodings(value){
 return [value,Buffer.from(value).toString('base64'),Buffer.from(value).toString('base64url'),Buffer.from(value).toString('hex'),createHash('sha256').update(value).digest('hex')];
}
function assertNoCanary(sinks,value){
 const serialized=JSON.stringify(sinks,(_k,v)=>v instanceof Error?{message:v.message,stack:v.stack,...v}:v);
 for(const needle of canaryEncodings(value))assert.ok(!serialized.includes(needle),'synthetic key canary escaped approved memory');
}
function networkSpies(t){
 const noCall=()=>{throw Error('blocked synthetic network call');};
 const http=require('node:http'),https=require('node:https'),net=require('node:net'),tls=require('node:tls'),dns=require('node:dns'),dgram=require('node:dgram');
 return [[globalThis,'fetch'],[http,'request'],[http,'get'],[https,'request'],[https,'get'],[net,'connect'],[net,'createConnection'],[net.Socket.prototype,'connect'],[tls,'connect'],[dns,'lookup'],[dns,'resolve'],[dns.promises,'lookup'],[dns.promises,'resolve'],[dgram,'createSocket'],[dgram.Socket.prototype,'send']]
  .map(([target,name])=>({target,name,spy:t.mock.method(target,name,noCall)}));
}
test('canary detector itself fails on deliberate raw and derived leaks in each diagnostic sink',()=>{
 for(const value of canaryEncodings(key)){
  for(const sink of [{status:{value}},{receipt:{value}},{error:new Error(value)},{log:[value]}])
   assert.throws(()=>assertNoCanary(sink,key),/synthetic key canary escaped/);
 }
 assert.doesNotThrow(()=>assertNoCanary({status:{keyPresent:true},receipt:{code:'BYOK_ADMITTED'},error:new Error('BYOK_UNAVAILABLE'),log:[]},key));
});
test('network detector itself catches deliberately invoked mocked calls without making any real connection',t=>{
 const spies=networkSpies(t);
 for(const {target,name,spy} of spies){
  assert.throws(()=>target[name](),/blocked synthetic network call/);
  assert.equal(spy.mock.callCount(),1);
 }
});
test('raw or derived key never appears in status, receipts, errors/logs; no network or provider invocation',t=>{
 const {g}=fixture(),spies=networkSpies(t);
 const noLog=()=>{throw Error('unexpected diagnostic call');};
 const logs=[t.mock.method(console,'log',noLog),t.mock.method(console,'error',noLog),t.mock.method(console,'warn',noLog)];
 const r=[g.setKey(a,'openai',key),g.grantConsent(a,select()),g.status(a,'openai')];
 const lease=issue(g);r.push(lease,g.claim(a,lease),g.claim(b,lease),g.setKey(a,'openai',key+'\n'),g.stats(),g.revoke(a,'openai'),g.status(a,'openai'));
 assert.equal(Object.hasOwn(g,'getKey'),false);assert.equal(Object.hasOwn(g,'getSecret'),false);
 assertNoCanary({receipts:r,diagnostics:logs.flatMap(spy=>spy.mock.calls.map(call=>call.arguments))},key);
 for(const {spy} of spies)assert.equal(spy.mock.callCount(),0);
 for(const spy of logs)assert.equal(spy.mock.callCount(),0);
});
test('logout wipes only owned buffers for exact session, raw canary exists there before wipe',t=>{
 const {g}=fixture(),allocated=[];const from=Buffer.from;
 t.mock.method(Buffer,'from',function(value,...args){const r=from.call(this,value,...args);if(value===key||value===second)allocated.push(r);return r;});
 seed(g,a,select(),key);const one=allocated.at(-1);
 seed(g,a,select('groq'),key);const two=allocated.at(-1);
 seed(g,otherSession,select(),second);const foreign=allocated.at(-1);
 assert.equal(one.toString('utf8'),key);assert.equal(two.toString('utf8'),key);assert.equal(foreign.toString('utf8'),second);
 code(g.logout(a),'BYOK_LOGGED_OUT');assert.ok(one.every(x=>x===0));assert.ok(two.every(x=>x===0));assert.equal(foreign.toString('utf8'),second);
 assertNoCanary([g.status(a,'openai'),g.status(a,'groq'),g.status(otherSession,'openai'),g.stats()],key);
 g.shutdown();assert.ok(foreign.every(x=>x===0));
});
test('failed claim at rate limit consumes lease; rekey or new session/provider does not reset per-user budget',()=>{
 const {g,advance}=fixture();seed(g);for(let i=0;i<6;i++)code(g.claim(a,issue(g)),'BYOK_ADMITTED');
 seed(g,a,select('groq'));seed(g,otherSession);
 const blocked=issue(g,otherSession),out=g.claim(otherSession,blocked);code(out,'REMOTE_RATE_LIMITED');assert.equal(out.retryAfterSeconds,60);
 code(g.claim(a,issue(g,a,select('groq'))),'REMOTE_RATE_LIMITED');
 code(g.setKey(a,'openai',second),'BYOK_KEY_SET');code(g.grantConsent(a,select()),'BYOK_CONSENT_GRANTED');
 code(g.claim(a,issue(g)),'REMOTE_RATE_LIMITED');advance(60000);
 notAdmitted(g.claim(otherSession,blocked));code(g.claim(otherSession,issue(g,otherSession)),'BYOK_ADMITTED');
});
test('malformed selection accessor cannot run or echo a key in errors',()=>{
 const {g}=fixture();seed(g);let invoked=0;
 const bad={...select()};Object.defineProperty(bad,'model',{enumerable:true,get(){invoked++;throw Error(key);}});
 code(g.grantConsent(a,bad),'BYOK_UNAVAILABLE');code(g.issue(a,bad),'BYOK_UNAVAILABLE');assert.equal(invoked,0);
 code(g.claim(a,issue(g)),'BYOK_ADMITTED');
});
test('repeated session logout for already disabled user does not fill global fence registry',()=>{
 const {g}=fixture();seed(g,b);code(g.disable(a),'BYOK_DISABLED');
 for(let i=0;i<300;i++)code(g.logout(p('a','tenant','disabled-session-'+i)),'BYOK_LOGGED_OUT');
 assert.equal(g.stats().closed,false);assert.equal(g.stats().blockedUsers,1);assert.equal(g.stats().blockedSessions,0);
 code(g.claim(b,issue(g,b)),'BYOK_ADMITTED');
});
test('rate clock failure between scoped lease check and global admission closes and wipes key registry',()=>{
 let flip=false,n=0;const {createByokSessionGrants}=require('../../../../../src/core/answer-only/byok/session-grants');
 const g=createByokSessionGrants({now:()=>flip?(++n===1?1000:999):1000});seed(g);code(g.claim(a,issue(g)),'BYOK_ADMITTED');
 const next=issue(g);flip=true;notAdmitted(g.claim(a,next));
 assert.equal(g.stats().closed,true);assert.equal(g.stats().entries,0);assert.equal(g.stats().pendingLeases,0);
 assert.notEqual(g.setKey(a,'openai',key).code,'BYOK_KEY_SET');
});
test('regrant identical binding invalidates prior lease; own provider revoke preserves other provider',()=>{
 const {g}=fixture();seed(g,a);seed(g,a,select('groq'));const older=issue(g);
 code(g.grantConsent(a,select()),'BYOK_CONSENT_GRANTED');notAdmitted(g.claim(a,older));
 code(g.revoke(a,'openai'),'BYOK_REVOKED');assert.equal(g.status(a,'groq').keyPresent,true);
 code(g.claim(a,issue(g,a,select('groq'))),'BYOK_ADMITTED');
});
test('logout does not refund admissions; fresh authenticated session stays within same user rolling limit',()=>{
 const {g,advance}=fixture();seed(g);
 for(let i=0;i<6;i++)code(g.claim(a,issue(g)),'BYOK_ADMITTED');
 code(g.logout(a),'BYOK_LOGGED_OUT');seed(g,otherSession);
 code(g.claim(otherSession,issue(g,otherSession)),'REMOTE_RATE_LIMITED');
 advance(60000);code(g.claim(otherSession,issue(g,otherSession)),'BYOK_ADMITTED');
});
test('scope-disable supersedes that user session tombstones without reactivating any session',()=>{
 const {g}=fixture();code(g.logout(a),'BYOK_LOGGED_OUT');code(g.logout(otherSession),'BYOK_LOGGED_OUT');assert.equal(g.stats().blockedSessions,2);
 code(g.disable(p('a','tenant','third')),'BYOK_DISABLED');assert.equal(g.stats().blockedSessions,0);assert.equal(g.stats().blockedUsers,1);
 for(const who of [a,otherSession,p('a','tenant','fresh')])assert.notEqual(g.setKey(who,'openai',key).code,'BYOK_KEY_SET');
});
test('inherited descriptor cannot manufacture a missing explicit provider selection',()=>{
 const {g}=fixture();seed(g);const prior=Object.getOwnPropertyDescriptor(Object.prototype,'providerId');
 try{
  Object.defineProperty(Object.prototype,'providerId',{configurable:true,value:{enumerable:true,value:'openai'}});
  const bad={model:select().model,origin:select().origin,contextScope:'CURRENT_ONLY',extra:true};
  code(g.grantConsent(a,bad),'BYOK_UNAVAILABLE');code(g.issue(a,bad),'BYOK_UNAVAILABLE');
 }finally{if(prior)Object.defineProperty(Object.prototype,'providerId',prior);else delete Object.prototype.providerId;}
});
test('logged-out session cannot disable another active session of same user',()=>{
 const {g}=fixture();seed(g,a);seed(g,otherSession);
 code(g.logout(a),'BYOK_LOGGED_OUT');code(g.disable(a),'BYOK_UNAVAILABLE');
 assert.equal(g.status(otherSession,'openai').keyPresent,true);
 code(g.claim(otherSession,issue(g,otherSession)),'BYOK_ADMITTED');
});
