'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const createServer=require('../../src/interfaces/http/server');
const OwnerAuthService=require('../../src/core/security/owner-auth-service');
const {openAttachmentStore}=require('../../src/infrastructure/persistence/attachments/staged-store');
const {acquireMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const attachment='/owner/chat/attachments';
const password='local-fixture-password';
const body=(name='note.txt',text='hello')=>JSON.stringify({files:[{name,contentBase64:Buffer.from(text).toString('base64')}]});
async function fixture(t,enabled=true){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-upload-http-'));
 const repoRoot=path.join(root,'repo'),storageParent=path.join(root,'private');
 fs.mkdirSync(repoRoot,{mode:0o700});fs.mkdirSync(storageParent,{mode:0o700});
 const lock=acquireMaintenanceLock({repoRoot,kind:'runtime'});
 const ownerAuth=new OwnerAuthService({password});
 const store=enabled?openAttachmentStore({repoRoot,maintenanceLock:lock,storageParent,tenantId:'local',ownerId:'owner',isActiveSession:id=>ownerAuth.isActiveSession(id)}):null;
 let calls=0,clears=0,onBegin=null;
 const instrumented=store?{begin(principal){const ticket=store.begin(principal);onBegin?.();return ticket;},beginClear:principal=>store.beginClear(principal),prune:()=>store.prune()}:null;
 const server=createServer({memoryRoutes:{home(){},add(){},delete(){}},agentRoutes:{createTask(){calls++;throw new Error('not an attachment action');}},ownerAuth,ownerAttachmentStore:instrumented,ownerChatStore:{async clear(){clears++;}}});
 t.after(async()=>{try{if(server.listening)await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}finally{store?.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 const signIn=async()=>{
   const response=await fetch(origin+'/owner/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password})});
   assert.equal(response.status,200);
   const token=await response.json();
   return {Origin:origin,Cookie:response.headers.get('set-cookie').split(';')[0],'X-ORIENT-CSRF':token.csrfToken,'Content-Type':'application/json'};
 };
 const headers=await signIn();
 return {origin,headers,signIn,admitted:()=>new Promise(resolve=>onBegin=resolve),post:(data,headersOverride=headers)=>fetch(origin+attachment,{method:'POST',headers:headersOverride,body:data}),records:()=>enabled?fs.readdirSync(path.join(storageParent,fs.readdirSync(storageParent)[0])).filter(name=>name!=='scope-v1'):[],calls:()=>calls,clears:()=>clears};
}
test('disabled by default; enabled path remains owner-authenticated and same origin',async t=>{
 const off=await fixture(t,false);assert.equal((await off.post(body())).status,404);
 const f=await fixture(t);assert.equal((await f.post(body(),{'Content-Type':'application/json'})).status,401);
 assert.equal((await f.post(body(),{...f.headers,'X-ORIENT-CSRF':'invalid'})).status,403);
 assert.equal((await f.post(body(),{...f.headers,Origin:'http://example.invalid'})).status,403);
 assert.equal(f.records().length,0);
 const accepted=await f.post(body('ملاحظة.txt','مرحبا'));
 assert.equal(accepted.status,201);const json=await accepted.json();assert.equal(json.ok,true);
 assert.deepEqual(Object.keys(json.attachments[0]).sort(),['expiresAt','id','mediaType','name','size']);
 assert.equal(json.attachments[0].size,Buffer.byteLength('مرحبا'));assert.equal(f.records().length,1);assert.equal(f.calls(),0);
});
test('invalid request is explicit and atomic; wire cap rejects declared length and chunked overflow',async t=>{
 const f=await fixture(t);
 for(const [data,status,code] of [[body('bad.pdf','text'),415,'ATTACHMENT_UNSUPPORTED_TYPE'],[body('../bad.txt','text'),400,'ATTACHMENT_INVALID_NAME'],[body('bad.txt','a\0b'),415,'ATTACHMENT_UNSUPPORTED_TYPE'],['{',400,'ATTACHMENT_INVALID_REQUEST'],[body('long.txt','x'.repeat(13000)),413,'ATTACHMENT_TOO_LARGE'],['x'.repeat(25000),413,'ATTACHMENT_REQUEST_TOO_LARGE']]){
   const response=await f.post(data);assert.equal(response.status,status);assert.equal((await response.json()).code,code);
 }
 const result=await new Promise((resolve,reject)=>{
   const request=http.request(f.origin+attachment,{method:'POST',headers:f.headers},response=>{let text='';response.setEncoding('utf8');response.on('data',chunk=>text+=chunk);response.on('end',()=>resolve({status:response.statusCode,json:JSON.parse(text)}));});
   request.on('error',reject);for(let i=0;i<4;i++)request.write('x'.repeat(8192));request.end();
 });
 assert.equal(result.status,413);assert.equal(result.json.code,'ATTACHMENT_REQUEST_TOO_LARGE');assert.equal(f.records().length,0);assert.equal(f.calls(),0);
});
test('history clear removes staged receipts; logout clears only its session and never invokes Runtime',async t=>{
 const f=await fixture(t);const second=await f.signIn();
 assert.equal((await f.post(body())).status,201);assert.equal((await f.post(body(),second)).status,201);assert.equal(f.records().length,2);
 const logout=await fetch(f.origin+'/owner/logout',{method:'POST',headers:f.headers});assert.equal(logout.status,200);assert.equal(f.records().length,1);
 const clear=await fetch(f.origin+'/owner/chat/history',{method:'DELETE',headers:second});assert.equal(clear.status,200);assert.equal((await clear.json()).cleared,true);
 assert.equal(f.records().length,0);assert.equal(f.calls(),0);assert.equal(f.clears(),1);
});

function rawRequest(f){
 let request;
 const response=new Promise((resolve,reject)=>{
   request=http.request(f.origin+attachment,{method:'POST',headers:f.headers},reply=>{let text='';reply.setEncoding('utf8');reply.on('data',chunk=>text+=chunk);reply.on('end',()=>resolve({status:reply.statusCode,json:JSON.parse(text)}));});
   request.on('error',reject);
 });
 return {request,response};
}
test('streaming UTF-8 body preserves split code points, malformed UTF-8 rejects without staging',async t=>{
 const f=await fixture(t);
 const bytes=Buffer.from(body('ملاحظة.txt','مرحبا'));
 const start=bytes.indexOf(Buffer.from('م'));
 const a=rawRequest(f);a.request.write(bytes.subarray(0,start+1));a.request.end(bytes.subarray(start+1));
 const good=await a.response;assert.equal(good.status,201);assert.equal(good.json.attachments[0].name,'ملاحظة.txt');
 const bad=rawRequest(f);bad.request.write(Buffer.concat([Buffer.from('{"files":[{"name":"'),Buffer.from([0xc0,0xaf])]));bad.request.end('x.txt","contentBase64":"eA=="}]}');
 const rejected=await bad.response;assert.equal(rejected.status,400);assert.equal(rejected.json.code,'ATTACHMENT_INVALID_ENCODING');assert.equal(f.records().length,1);
});
test('real clear fences a request admitted before the delete; it cannot resurrect staged data',async t=>{
 const f=await fixture(t);
 const admitted=f.admitted();
 const a=rawRequest(f);a.request.write('{"files":[');
 await admitted;
 const clear=await fetch(f.origin+'/owner/chat/history',{method:'DELETE',headers:f.headers});
 assert.equal(clear.status,200);assert.equal(f.clears(),1);
 a.request.end('{"name":"late.txt","contentBase64":"eA=="}]}');
 const late=await a.response;assert.equal(late.status,409);assert.equal(late.json.code,'ATTACHMENT_REQUEST_INVALIDATED');
 assert.equal(f.records().length,0);assert.equal(f.calls(),0);
});
test('two admitted requests exhaust the owner slots without an unbounded waiting queue',async t=>{
 const f=await fixture(t);
 const first=f.admitted();const a=rawRequest(f);a.request.write('{"files":[');await first;
 const second=f.admitted();const b=rawRequest(f);b.request.write('{"files":[');await second;
 const third=await f.post(body());assert.equal(third.status,429);assert.equal((await third.json()).code,'ATTACHMENT_CAPACITY_EXCEEDED');
 a.request.end('{"name":"1.txt","contentBase64":"eA=="}]}');b.request.end('{"name":"2.txt","contentBase64":"eA=="}]}');
 assert.equal((await a.response).status,201);assert.equal((await b.response).status,201);assert.equal(f.records().length,2);
});
test('logout during an admitted upload invalidates the ticket before commit',async t=>{
 const f=await fixture(t);
 const admitted=f.admitted();
 const a=rawRequest(f);a.request.write('{"files":[');await admitted;
 const logout=await fetch(f.origin+'/owner/logout',{method:'POST',headers:f.headers});assert.equal(logout.status,200);
 a.request.end('{"name":"late.txt","contentBase64":"eA=="}]}');
 const result=await a.response;assert.equal(result.status,409);assert.equal(result.json.code,'ATTACHMENT_REQUEST_INVALIDATED');
 assert.equal(f.records().length,0);assert.equal(f.calls(),0);
});
