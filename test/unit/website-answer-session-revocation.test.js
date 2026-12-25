'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events');
const {createOwnerServer}=require('../../server');
async function fixture(t,earlyUserSessionRevocation,fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'orient-session-revoke-'));
 let unblock,entered,enteredSecond,count=0;
 const gate=new Promise(resolve=>unblock=resolve),arrived=new Promise(resolve=>entered=resolve),arrivedSecond=new Promise(resolve=>enteredSecond=resolve);
 const instance=createOwnerServer({dataDir:dir,bootstrapPassword:'fixture-owner-bootstrap-3X!',log(){},
  earlyUserSessionRevocation,onUserPairingRevoked(){if(++count===1)entered();else enteredSecond();return gate;}});
 instance.server.listen(0,'127.0.0.1');await once(instance.server,'listening');
 const origin='http://127.0.0.1:'+instance.server.address().port;
 const send=(url,body,cookie,method='POST')=>fetch(origin+url,{method,headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
 const get=(url,cookie)=>fetch(origin+url,{headers:{Cookie:cookie}});
 const asCookie=res=>res.headers.get('set-cookie').split(';',1)[0];
 try{
  const registered=await send('/api/auth/register',{username:'RevokeFixture',password:'fixture-user-2X!pass'});
  assert.equal(registered.status,201);const cookie=asCookie(registered);
  assert.deepEqual(await registered.json(),{ok:true,username:'RevokeFixture',role:'user'});
  const resolved=()=>instance.resolveUserSession({headers:{cookie}});
  assert.ok(resolved());await fn({send,get,cookie,resolved,arrived,arrivedSecond,unblock,asCookie});
 }finally{unblock();await new Promise(resolve=>instance.server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});}
}
test('enabled chat fences old user session before async pairing cleanup',async t=>{
 await fixture(t,true,async({send,cookie,resolved,arrived,unblock,asCookie})=>{
  const rotation=send('/api/auth/password',{currentPassword:'fixture-user-2X!pass',password:'fixture-user-3X!pass',confirmPassword:'fixture-user-3X!pass'},cookie);
  await arrived;
  try{assert.equal(resolved()===null,true);}finally{unblock();}
  const response=await rotation;assert.equal(response.status,200);assert.notEqual(asCookie(response),cookie);assert.equal(resolved()===null,true);
 });
});
for(const patch of [false,true])test('disable+enable during pairing cleanup cannot resurrect old session, patch='+patch,async t=>{
 await fixture(t,true,async({send,get,cookie,resolved,arrived,unblock,asCookie})=>{
  const auth=await send('/api/owner/login',{username:'Admin',password:'fixture-owner-bootstrap-3X!'});
  const rotated=await send('/api/owner/password',{password:'fixture-owner-new-3X!',confirmPassword:'fixture-owner-new-3X!'},asCookie(auth));
  assert.equal(rotated.status,200);const owner=asCookie(rotated);
  const session=resolved();assert.ok(session);
  const id=session.userId;
  assert.match(id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const accounts=await get('/api/owner/users',owner);
  assert.equal(accounts.status,200);const listed=await accounts.json();
  assert.equal(listed.count,1);assert.equal(listed.users.length,1);
  assert.equal(listed.users[0].username,'RevokeFixture');
  assert.equal(listed.users[0].role,'user');assert.equal(listed.users[0].id,id);
  const route='/api/owner/users/'+id+(patch?'':'/status'),method=patch?'PATCH':'POST';
  const disabled=send(route,{disabled:true},owner,method);await arrived;
  try{
   assert.equal((await send(route,{disabled:false},owner,method)).status,200);
   assert.equal(resolved()===null,true);
  }finally{unblock();}
  assert.equal((await disabled).status,200);
 });
});

test('a second durable rotation prevents the old in-flight rotation from issuing a replacement session',async t=>{
 await fixture(t,true,async({send,cookie,arrived,arrivedSecond,unblock,asCookie})=>{
  const first=send('/api/auth/password',{currentPassword:'fixture-user-2X!pass',password:'fixture-user-3X!pass',confirmPassword:'fixture-user-3X!pass'},cookie);
  await arrived;
  const current=await send('/api/auth/login',{username:'RevokeFixture',password:'fixture-user-3X!pass'});
  assert.equal(current.status,200);
  const second=send('/api/auth/password',{currentPassword:'fixture-user-3X!pass',password:'fixture-user-4X!pass',confirmPassword:'fixture-user-4X!pass'},asCookie(current));
  await arrivedSecond;unblock();
  const a=await first,b=await second;
  assert.equal(a.status,409);assert.equal(a.headers.get('set-cookie'),null);assert.equal(b.status,200);
 });
});
