'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {once}=require('node:events'),{execFileSync}=require('node:child_process');
async function exercise(){
 const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{once}=require('node:events');
 // A real loopback socket with a synthetic sentinel; no model installed,
 // and even a probe is detectable. Configure the normal model provider in
 // flag=1, plus unrecognized readiness-shaped env values, not a fake guard.
 let daemonConnections=0;
 const daemon=http.createServer((_req,res)=>{res.writeHead(500);res.end();});
 daemon.on('connection',()=>daemonConnections++);
 daemon.listen(0,'127.0.0.1');await once(daemon,'listening');
 process.env.ORIENT_OLLAMA_BASE_URL='http://127.0.0.1:'+daemon.address().port;
 const {server,runtime,modelRouter}=require('./app.js');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port,base='/api/v1/user/chat';
 const cookie=r=>r.headers.get('set-cookie').split(';',1)[0];
 const post=(url,body,headers={})=>fetch(origin+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:typeof body==='string'?body:JSON.stringify(body),redirect:'manual'});
 const get=(url,headers={})=>fetch(origin+url,{headers,redirect:'manual'});
 const password='fixture-passphrase-user-9X!';
 const users=[];
 const enabled=process.env.ORIENT_ANSWER_ONLY_ENABLED==='1';
 const ownerLogin=await post('/api/owner/login',{username:'Admin',password:process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD});
 assert.equal(ownerLogin.status,200);const oldOwner=cookie(ownerLogin),ownerPayload=await ownerLogin.json();
 const rotatedOwner=await post('/api/owner/password',{password:'fixture-owner-rotated-3Z!',confirmPassword:'fixture-owner-rotated-3Z!'},{Cookie:oldOwner,'X-Orient-CSRF':ownerPayload.csrfToken});
 assert.equal(rotatedOwner.status,200);const owner=cookie(rotatedOwner);
 for(const name of ['TurnFixtureA','TurnFixtureB']){
  assert.equal((await post('/api/auth/register',{username:name,password})).status,201);
  const login=await post('/api/auth/login',{username:name,password});assert.equal(login.status,200);
  const c=cookie(login);const session=await get(base+'/session',{Cookie:c});assert.equal(session.status,enabled?200:404);
  if(!enabled){users.push({Cookie:c});continue;}
  const s=await session.json();assert.equal(s.answerReady,false);users.push({Cookie:c,'X-Orient-CSRF':s.csrfToken,'X-Orient-User-Chat-Session':s.sessionTag});
 }
 const auditEvents=[];
 const Audit=require('./src/infrastructure/security/json-access-audit.repository');
 const record=Audit.prototype.record;
 Audit.prototype.record=function(event){auditEvents.push(event);return record.call(this,event);};
 const sensitiveMarkers=['SYNTHETIC_PRIVATE_UA_FIXTURE'];
 const [a,b]=users,folder=path.join(process.cwd(),'data','agent','conversations-v3');
 let modelCalls=0;
 for(const [obj,methods] of [[runtime,['execute','resume','cancel']],[runtime.toolRegistry,['execute']],[modelRouter,['complete','completeStream']]])for(const method of methods)if(typeof obj?.[method]==='function')obj[method]=()=>{modelCalls++;throw Error('unexpected dispatch');};
 assert.equal(fs.existsSync(folder),false);
 if(!enabled){
  for(const route of ['/initialize','/tickets','/turns','/turns/cancel']){
   const denied=await post(base+route,{},a);assert.equal(denied.status,404);assert.equal(await denied.text(),'{"code":"USER_CHAT_UNAVAILABLE"}');
  }
  for(const route of ['/session','/conversations/11111111-1111-4111-8111-111111111111/requests/11111111-1111-4111-8111-111111111111']){
   const denied=await get(base+route,a);assert.equal(denied.status,404);assert.equal(await denied.text(),'{"code":"USER_CHAT_UNAVAILABLE"}');
  }
  assert.equal((await get('/user/chat/session',a)).status,200);
  assert.equal(fs.existsSync(folder),false);
  assert.equal(require.cache[require.resolve('./src/infrastructure/persistence/conversations/conversation-store')],undefined);
  assert.equal(Object.keys(require.cache).some(x=>x.endsWith('/core/answer-only/user-chat-lifecycle.js')),false);
  assert.equal(daemonConnections,0);await new Promise(resolve=>daemon.close(resolve));
  process.kill(process.pid,'SIGTERM');return;
 }
 assert.equal((await post(base+'/initialize',{}, {...a,Cookie:owner})).status,401);
 assert.equal((await post(base+'/initialize',{}, {...a,Cookie:a.Cookie+'; '+owner})).status,401);
 assert.equal((await post(base+'/tickets',{kind:'create'},a)).status,409);
 assert.equal((await post(base+'/initialize',{}, {...a,'X-Orient-CSRF':'a'.repeat(43)})).status,403);
 assert.equal(fs.existsSync(folder),false);
 for(const h of [a,b]){
  const initialized=await post(base+'/initialize',{},h);assert.equal(initialized.status,200);
  const init=await initialized.json();assert.equal(init.answerReady,false);assert.match(init.initTag,/^[a-f0-9]{64}$/);h['X-Orient-User-Chat-Init']=init.initTag;sensitiveMarkers.push(init.initTag,h['X-Orient-User-Chat-Session'],h.Cookie);
 }
 {
  // No HTTP option or invented route can manufacture readiness.
  assert.equal((await post(base+'/initialize',{answerReady:'true'},a)).status,400);
  assert.equal((await post(base+'/ready',{},a)).status,404);
  const missingInit={...a};delete missingInit['X-Orient-User-Chat-Init'];
  const missingResponse=await post(base+'/tickets',{kind:'create'},missingInit);
  const foreignResponse=await post(base+'/tickets',{kind:'create'},{...a,'X-Orient-User-Chat-Init':b['X-Orient-User-Chat-Init']});
  assert.equal(missingResponse.status,409);assert.equal(foreignResponse.status,409);assert.deepEqual(await missingResponse.json(),await foreignResponse.json());
  // Two spellings of the same decoded key, while below the field-count cap.
  // This specifically exercises the duplicate-key guard (not the size cap).
  assert.equal((await post(base+'/tickets','{"kind":"create","\\u006bind":"create"}',a)).status,400);
  const issue=await post(base+'/tickets',{kind:'create'},a);assert.equal(issue.status,200);const ticket=await issue.json();sensitiveMarkers.push(ticket.ticket,ticket.conversationId,ticket.requestId);
  const lookup=base+'/conversations/'+ticket.conversationId+'/requests/'+ticket.requestId;
  const missing=await get(lookup,a);assert.equal(missing.status,200);const missingBody=await missing.json();assert.equal(missingBody.state,'UNKNOWN');
  const wrong=await post(base+'/turns',{kind:'create',ticket:ticket.ticket,input:'x'},b);assert.notEqual(wrong.status,200);
  const bad=await post(base+'/turns','{"kind":"create","ticket":'+JSON.stringify(ticket.ticket)+',"input":"a","\\u0069nput":"b"}',a);
  assert.equal(bad.status,400);
  for(const malformed of [
   JSON.stringify({kind:'create',ticket:ticket.ticket,input:'x',userId:'other'}),
   JSON.stringify({kind:'create',ticket:ticket.ticket,input:{text:'nested'}}),
   '{"kind":"create","ticket":'+JSON.stringify(ticket.ticket)+',"input":"\\ud800"}',
   '{"kind":"create","ticket":'+JSON.stringify(ticket.ticket)+',"input":"x",}'
  ])assert.equal((await post(base+'/turns',malformed,a)).status,400);
  const asciiBody=JSON.stringify({kind:'create',ticket:ticket.ticket,input:'x'.repeat(4000)});
  const duplicateHost=await new Promise((resolve,reject)=>{
   const q=http.request(origin+base+'/turns',{method:'POST',headers:['Host',new URL(origin).host,'Host',new URL(origin).host,'Origin',origin,'Content-Type','application/json',...Object.entries(a).flat()]},res=>{
    res.resume();res.on('end',()=>resolve(res.statusCode));});q.on('error',reject);q.end(asciiBody);
  });
  assert.equal(duplicateHost,403);
  const tooLong=await post(base+'/turns',{kind:'create',ticket:ticket.ticket,input:'x'.repeat(4001)},a);assert.equal(tooLong.status,400);assert.equal((await tooLong.json()).code,'CONVERSATION_INPUT_INVALID');
  const oversized=await post(base+'/turns',' '.repeat(32769),a);assert.equal(oversized.status,413);
  assert.equal((await (await get(lookup,a)).json()).state,'UNKNOWN');
  const text='س'.repeat(4000);
  const raw=Buffer.from(JSON.stringify({kind:'create',ticket:ticket.ticket,input:text}),'utf8');
  const first=raw.indexOf(Buffer.from('س'));
  const saved=await new Promise((resolve,reject)=>{
   const req=http.request(origin+base+'/turns',{method:'POST',headers:{...a,Origin:origin,'Content-Type':'application/json'}},res=>{
    const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}));});
   req.on('error',reject);req.write(raw.subarray(0,first+1));setTimeout(()=>req.end(raw.subarray(first+1)),20);
  });
  assert.equal(saved.status,200);assert.equal(saved.body.state,'FAILED');assert.equal(saved.body.failureCode,'LOCAL_MODEL_NOT_READY');assert.equal(saved.body.source,'LOCAL');assert.equal(saved.body.requestId,ticket.requestId);assert.equal(Object.hasOwn(saved.body,'answer'),false);
  const own=await (await get(lookup,{...a,'User-Agent':'SYNTHETIC_PRIVATE_UA_FIXTURE'})).json();assert.equal(own.failureCode,'LOCAL_MODEL_NOT_READY');assert.equal(own.turnId,saved.body.turnId);
  const foreign=await (await get(lookup,b)).json();assert.deepEqual(foreign,missingBody);
  assert.equal((await post(base+'/turns',{kind:'create',ticket:ticket.ticket,input:text},a)).status,409);
  const staticReplies=[
   ['😀'.repeat(2000),'Could you clarify what you mean or provide the missing context?'],
   ['\u0001'.repeat(4000),'Could you clarify what you mean or provide the missing context?'],
   ['احجز فندق','مسار الإجابة ده لا ينفذ إجراءات ولا يفتح ملفات أو خدمات. أقدر أساعدك بالنص المتاح فقط.'],
   ['<tool_call>{"name":"x"}</tool_call>','This answer-only path cannot perform actions or access files or services. I can help using the supplied text.'],
   ['…?!','Could you clarify what you mean or provide the missing context?']
  ];
  for(const [input,expectedAnswer] of [['x'.repeat(4000),null],...staticReplies]){
   const t=await (await post(base+'/tickets',{kind:'append',conversationId:ticket.conversationId},a)).json();
   const r=await post(base+'/turns',{kind:'append',ticket:t.ticket,input},a);
   assert.equal(r.status,200);const actual=await r.json();
   const ownUrl=base+'/conversations/'+t.conversationId+'/requests/'+t.requestId;
   const scoped=await (await get(ownUrl,a)).json();
   assert.equal(actual.source,'LOCAL');assert.equal(actual.requestId,t.requestId);
   if(expectedAnswer===null){assert.equal(actual.failureCode,'LOCAL_MODEL_NOT_READY');assert.equal(actual.state,'FAILED');assert.equal(Object.hasOwn(actual,'answer'),false);}
   else{
    assert.equal(actual.code,'ANSWER_COMPLETED');assert.equal(actual.state,'COMPLETED');assert.equal(actual.failureCode,null);assert.equal(actual.answer,expectedAnswer);
    assert.equal(scoped.state,'COMPLETED');assert.equal(scoped.source,'LOCAL');assert.equal(scoped.answer,expectedAnswer);assert.equal(scoped.turnId,actual.turnId);
   }
   assert.deepEqual(await (await get(ownUrl,b)).json(),missingBody);
   assert.equal((await post(base+'/turns',{kind:'append',ticket:t.ticket,input},a)).status,409);
  }
  const cancel=await (await post(base+'/tickets',{kind:'create'},a)).json();
  assert.equal((await post(base+'/turns/cancel',{kind:'create',ticket:cancel.ticket},a)).status,200);
  assert.equal((await post(base+'/turns',{kind:'create',ticket:cancel.ticket,input:'refused'},a)).status,409);
  assert.equal((await (await get(base+'/conversations/'+cancel.conversationId+'/requests/'+cancel.requestId,a)).json()).state,'UNKNOWN');
  // Revoke an actual website session after the server receives the first
  // chunk and before the final chunk; do not rely on a timer ordering.
  const mid=await (await post(base+'/tickets',{kind:'create'},a)).json();
  const midBody=JSON.stringify({kind:'create',ticket:mid.ticket,input:'revoked before final chunk'});
  let firstChunk;const received=new Promise(resolve=>firstChunk=resolve);
  const observer=req=>{
   if(req.url===base+'/turns')req.once('data',()=>{server.removeListener('request',observer);firstChunk();});
  };
  server.prependListener('request',observer);
  const rejected=await new Promise((resolve,reject)=>{
   const q=http.request(origin+base+'/turns',{method:'POST',headers:{...a,Origin:origin,'Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
   q.on('error',reject);q.write(midBody.slice(0,10));
   (async()=>{await received;assert.equal((await post('/api/auth/logout',{},a)).status,200);q.end(midBody.slice(10));})().catch(e=>q.destroy(e));
  });
  assert.equal(rejected,401);
  const nextLogin=await post('/api/auth/login',{username:'TurnFixtureA',password});assert.equal(nextLogin.status,200);
  const nextCookie=cookie(nextLogin),nextSession=await (await get(base+'/session',{Cookie:nextCookie})).json();
  const next={Cookie:nextCookie,'X-Orient-CSRF':nextSession.csrfToken,'X-Orient-User-Chat-Session':nextSession.sessionTag};
  assert.equal((await post(base+'/tickets',{kind:'create'},{...next,'X-Orient-User-Chat-Init':a['X-Orient-User-Chat-Init']})).status,409);
  const init=await (await post(base+'/initialize',{},next)).json();
  next['X-Orient-User-Chat-Init']=init.initTag;
  assert.equal((await (await get(base+'/conversations/'+mid.conversationId+'/requests/'+mid.requestId,next)).json()).state,'UNKNOWN');
  assert.equal((await (await get(lookup,next)).json()).failureCode,'LOCAL_MODEL_NOT_READY');
  // The authenticated replacement session must not reuse a previous ticket.
  assert.equal((await post(base+'/turns',{kind:'create',ticket:mid.ticket,input:'no replay'},next)).status,400);
  const expiring=await (await post(base+'/tickets',{kind:'create'},next)).json();
  const priorNow=performance.now.bind(performance),descriptor=Object.getOwnPropertyDescriptor(performance,'now');
  Object.defineProperty(performance,'now',{configurable:true,value:()=>priorNow()+61000});
  try{
   assert.equal((await post(base+'/turns',{kind:'create',ticket:expiring.ticket,input:'expired ticket'},next)).status,400);
   assert.equal((await (await get(base+'/conversations/'+expiring.conversationId+'/requests/'+expiring.requestId,next)).json()).state,'UNKNOWN');
  }finally{if(descriptor)Object.defineProperty(performance,'now',descriptor);else delete performance.now;}
 }
 assert.ok(auditEvents.filter(e=>e.route==='/_unmatched').length>=10);
 const auditText=JSON.stringify(auditEvents);
 for(const marker of sensitiveMarkers)assert.equal(auditText.includes(marker),false,'audit must omit chat inputs, route IDs, and session material');
 assert.equal(auditText.includes('س'.repeat(4000)),false);
 assert.equal(modelCalls,0);assert.equal(daemonConnections,0);await new Promise(resolve=>daemon.close(resolve));
 assert.equal(Object.keys(require.cache).some(x=>x.endsWith('/core/answer-only/coordinator.js')||x.endsWith('/core/answer-only/local-text-guard.js')),false);
 assert.equal(Object.keys(require.cache).some(x=>x.endsWith('/core/answer-only/deterministic-coordinator.js')),true);
 process.kill(process.pid,'SIGTERM');
}
for(const engine of ['json','sqlite'])for(const flag of ['0','1'])test('actual app v3 turn admission '+engine+' flag='+flag,{timeout:90000,skip:process.platform!=='linux'},async()=>{
 const source=path.resolve(__dirname,'../..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-2c-turn-'));
 try{
  const project=path.join(root,'project');fs.cpSync(source,project,{recursive:true,filter(file){const top=path.relative(source,file).split(path.sep)[0];return !['.git','node_modules','data','.orient-data','coverage','artifacts'].includes(top)&&!top.startsWith('.env');}});
  if(fs.existsSync(path.join(source,'node_modules')))fs.symlinkSync(path.join(source,'node_modules'),path.join(project,'node_modules'),'junction');
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  execFileSync(process.execPath,['-e','('+exercise.toString()+')().catch(e=>{console.error(e);process.exit(1);});'],{cwd:project,timeout:80000,maxBuffer:2*1024*1024,env:{...process.env,NODE_ENV:'test',ORIENT_TEST_COMPOSITION:'1',
   ORIENT_OWNER_BOOTSTRAP_PASSWORD:'fixture-bootstrap-owner-8Z!',ORIENT_OWNER_EMAIL:'turn-fixture@orient.invalid',ORIENT_DATA_DIR:path.join(project,'.orient-data'),ORIENT_ACTION_AUDIT_DIRECTORY:path.join(root,'audit'),
   ORIENT_ANSWER_ONLY_ENABLED:flag,ORIENT_PERSISTENCE:engine,ORIENT_PERSISTENCE_PROFILE:'local',ORIENT_PERSISTENCE_CAPABILITIES:'',ORIENT_TENANT_ID:'local',ORIENT_DATABASE_URL:'',DATABASE_URL:'',ORIENT_MODEL_PROVIDER:flag==='1'?'ollama':'none',ORIENT_OLLAMA_BASE_URL:'http://127.0.0.1:1',ORIENT_OLLAMA_MODEL:'synthetic:fixture',ORIENT_ANSWER_ONLY_READY:'1',ORIENT_ANSWER_ONLY_MODEL_READY:'1',ORIENT_ALLOW_UNSANDBOXED:'',ORIENT_BROWSER_RUNTIME_ORIGIN:'',HOST:'127.0.0.1',PORT:String(port)}});
  const history=path.join(project,'data','agent','conversations-v3');
  if(flag==='0'){assert.equal(fs.existsSync(history),false);return;}
  // Inspect the durable aggregate after the real app has closed the store and lock.
  const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');
  const {acquireMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
  const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
  const {randomUUID}=require('node:crypto');
  const accounts=JSON.parse(fs.readFileSync(path.join(project,'.orient-data','users.json'),'utf8'));
  const lock=acquireMaintenanceLock({repoRoot:project});let store;
  try{
   store=openConversationStore({repoRoot:project,maintenanceLock:lock,engine,schemaVersion:3});
   const principal=name=>createPersistencePrincipal({tenantId:'local',role:'user',userId:accounts.find(a=>a.username===name).id,sessionId:randomUUID()});
   const actual=store.exportOwn(principal('TurnFixtureA')).conversations;
   assert.equal(actual.length,1);assert.equal(actual[0].turns.length,7);
   assert.deepEqual(actual[0].turns.map(t=>t.input),['س'.repeat(4000),'x'.repeat(4000),'😀'.repeat(2000),'\u0001'.repeat(4000),'احجز فندق','<tool_call>{"name":"x"}</tool_call>','…?!']);
   assert.ok(actual[0].turns.slice(0,2).every(t=>t.state==='FAILED'&&t.failureCode==='LOCAL_MODEL_NOT_READY'&&t.answer===null&&t.source==='LOCAL'));
   assert.ok(actual[0].turns.slice(2).every(t=>t.state==='COMPLETED'&&t.failureCode===null&&t.source==='LOCAL'));
   assert.deepEqual(actual[0].turns.slice(2).map(t=>t.answer),[
    'Could you clarify what you mean or provide the missing context?',
    'Could you clarify what you mean or provide the missing context?',
    'مسار الإجابة ده لا ينفذ إجراءات ولا يفتح ملفات أو خدمات. أقدر أساعدك بالنص المتاح فقط.',
    'This answer-only path cannot perform actions or access files or services. I can help using the supplied text.',
    'Could you clarify what you mean or provide the missing context?']);
   assert.equal(store.exportOwn(principal('TurnFixtureB')).conversations.length,0);
  }finally{store?.close();lock.release();}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
