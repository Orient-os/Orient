'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPersistencePrincipal}=require('../../../../../src/core/security/persistence-principal');
const p=(userId='a',sessionId='s',tenantId='t',role='user')=>createPersistencePrincipal({tenantId,userId,sessionId,role});
const f=()=>{let now=0;const {createRateAdmission}=require('../../../../../src/core/answer-only/byok/rate-admission');return {rate:createRateAdmission({now:()=>now}),advance:n=>{now+=n;}};};
const take=(r,who=p())=>assert.equal(r.claim(who).code,'BYOK_ADMITTED');
test('per tenant/user rolling minute exact boundary; new session does not reset',()=>{
 const {rate,advance}=f();for(let i=0;i<6;i++)take(rate);
 assert.deepEqual(rate.claim(p('a','different')),{code:'REMOTE_RATE_LIMITED',retryAfterSeconds:60});
 advance(59999);assert.equal(rate.claim(p()).retryAfterSeconds,1);advance(1);take(rate,p('a','different'));
 assert.equal(rate.status().activeScopes,1);
});
test('per tenant/user rolling hourly cap and truthful retry-after',()=>{
 const {rate,advance}=f();
 for(let m=0;m<5;m++){for(let i=0;i<6;i++)take(rate);advance(60000);}
 assert.deepEqual(rate.claim(p()),{code:'REMOTE_RATE_LIMITED',retryAfterSeconds:3300});
 advance(3299999);assert.equal(rate.claim(p()).retryAfterSeconds,1);advance(1);take(rate);
});
test('Runtime rolling minute and hour caps aggregate users/tenants',()=>{
 const {rate,advance}=f();
 for(let minute=0;minute<5;minute++){
  for(let i=0;i<6;i++){take(rate,p('a'));take(rate,p('a','s','other'));}
  assert.deepEqual(rate.claim(p('third')),{code:'REMOTE_RATE_LIMITED',retryAfterSeconds:minute===4?3360:60});
  advance(60000);
 }
 assert.deepEqual(rate.claim(p('third')),{code:'REMOTE_RATE_LIMITED',retryAfterSeconds:3300});advance(3300000);take(rate,p('third'));
});
test('rejects do not allocate unbounded scopes and expired records are pruned',()=>{
 const {rate,advance}=f();
 for(let m=0;m<5;m++){for(let j=0;j<12;j++)take(rate,p('user-'+(m*12+j)));advance(60000);}
 for(let j=0;j<300;j++)assert.equal(rate.claim(p('rejected-'+j)).code,'REMOTE_RATE_LIMITED');
 assert.equal(rate.status().activeScopes,60);
 advance(3600000);take(rate,p('new'));assert.equal(rate.status().activeScopes,1);
});
test('monotonic clock rollback and unauthenticated/owner scopes fail closed',()=>{
 const {rate,advance}=f();take(rate);assert.notEqual(rate.claim({...p()}).code,'BYOK_ADMITTED');
 assert.notEqual(rate.claim(p('a','s','t','owner')).code,'BYOK_ADMITTED');
 advance(-1);assert.notEqual(rate.claim(p()).code,'BYOK_ADMITTED');advance(100000);assert.notEqual(rate.claim(p()).code,'BYOK_ADMITTED');
});
test('unrepresentable rolling-window clock timestamps fail closed, not an unlimited cap',()=>{
 const {createRateAdmission}=require('../../../../../src/core/answer-only/byok/rate-admission');
 const rate=createRateAdmission({now:()=>Number.MAX_VALUE});
 assert.notEqual(rate.claim(p()).code,'BYOK_ADMITTED');assert.equal(rate.status().closed,true);
});
