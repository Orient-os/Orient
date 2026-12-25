'use strict';
// Synthetic fixture only; no actual Ollama daemon or user data.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const http=require('node:http'),{randomUUID,createHash}=require('node:crypto');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');
const {createLocalTextGuard}=require('../../src/core/answer-only/local-text-guard');
const {createAnswerOnlyCoordinator}=require('../../src/core/answer-only/coordinator');
const model='synthetic:local',digest='a'.repeat(64);
const p=()=>createPersistencePrincipal({tenantId:'synthetic',userId:'answer-a',role:'user',sessionId:randomUUID()});
const reply=content=>({model,done:true,done_reason:'stop',message:{role:'assistant',content}});
const tags=()=>({models:[{model,name:model,digest}]});
function kill(){process.kill(process.pid,'SIGKILL');}
async function crash(root,engine,mode){
 const lock=acquireMaintenanceLock({repoRoot:root}),s=openConversationStore({repoRoot:root,engine,maintenanceLock:lock}),principal=p();
 const store=mode==='commit'?{...s,commitTurn(...args){s.commitTurn(...args);kill();}}:s;
 const guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,transport:{tags:async()=>tags(),chat:async body=>{
   if(mode==='pending')kill();
   return reply(body.format?'{"disposition":"ANSWER_ONLY"}':'SYNTHETIC_CRASH_ANSWER');
 }}});
 const c=createAnswerOnlyCoordinator({store,guard}),issued=c.issueCreate(principal);
 fs.writeSync(1,JSON.stringify({conversationId:issued.conversationId,requestId:issued.requestId})+'\n');
 await c.submit(principal,{kind:'create',ticket:issued.ticket,input:'SYNTHETIC_CRASH_INPUT'});
 process.exitCode=8; // must actually hit the intended SIGKILL
}
async function canary(root,engine,revoked=false){
 assert.match(fs.readFileSync('/proc/self/limits','utf8'),/^Max core file size\s+0\s+0\s+bytes/m);
 process.report.reportOnFatalError=false;process.report.reportOnSignal=false;process.report.reportOnUncaughtException=false;
 process.report.directory=path.join(root,'dumps');
 const nonce=process.env.ORIENT_TEST_ANSWER_NONCE;assert.match(nonce,/^[0-9a-f-]{36}$/);delete process.env.ORIENT_TEST_ANSWER_NONCE;
 const input='ANSWER_INPUT_'+nonce,answer='ANSWER_OUTPUT_'+nonce;
 const encoded=x=>[x,Buffer.from(x).toString('base64'),Buffer.from(x).toString('base64url'),Buffer.from(x).toString('hex'),createHash('sha256').update(x).digest('hex')];
 const outputNeedles=encoded(answer),needles=[...encoded(input),...outputNeedles];
 function noContent(bytes){const value=Buffer.isBuffer(bytes)?bytes:Buffer.from(String(bytes));assert.ok(needles.every(n=>!value.includes(n)),'sensitive canary outside authorized payload');}
 const repo=path.join(root,'repo'),privateRoot=path.join(repo,'data','agent','conversations-v2'),lockRoot=path.join(repo,'data','agent','.orient-maintenance.lock');
 const within=(f,dir)=>f===dir||f.startsWith(dir+path.sep),writes=new Set(),native=new Set();
 const originals={};
 function destination(value,bytes){
   if(typeof value==='number'){if(value<3){if(bytes!==undefined)noContent(bytes);return;}value=fs.readlinkSync('/proc/self/fd/'+value);}
   assert.equal(typeof value,'string');const f=path.resolve(value);writes.add(f);
   if(within(f,privateRoot)){
    if(revoked&&bytes!==undefined){const raw=Buffer.isBuffer(bytes)?bytes:Buffer.from(String(bytes));assert.ok(outputNeedles.every(n=>!raw.includes(n)),'late output written');}
    return;
   }
   assert.ok([repo,path.join(repo,'data'),path.join(repo,'data','agent')].includes(f)||within(f,lockRoot),'unexpected writable path');
   if(bytes!==undefined)noContent(bytes);
 }
 function hook(name,check){const orig=fs[name];originals[name]=orig;fs[name]=function(...args){check(...args);return orig.apply(this,args);};}
 hook('openSync',(f,flags)=>{if(typeof flags==='string'?/[wa+]/.test(flags):(flags&(fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_APPEND))!==0)destination(f);});
 for(const k of ['writeFileSync','appendFileSync','writeSync'])hook(k,(f,bytes)=>destination(f,bytes));
 for(const k of ['mkdirSync','unlinkSync','rmSync','rmdirSync','truncateSync','chmodSync','chownSync'])hook(k,f=>destination(f));
 hook('renameSync',(a,b)=>{destination(a);destination(b);});
 function audit(){
  for(const n of fs.readdirSync('/proc/self/fd')){
   if(+n<3)continue;
   try{
    const f=fs.readlinkSync('/proc/self/fd/'+n),info=fs.readFileSync('/proc/self/fdinfo/'+n,'utf8'),m=/^flags:\s+([0-7]+)/m.exec(info);
    if(m&&(parseInt(m[1],8)&3)!==0&&f.startsWith('/')&&!f.startsWith('/dev/')){destination(f);native.add(f);}
   }catch(e){if(e.code!=='ENOENT')throw e;}
  }
 }
 const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  res.setHeader('content-type','application/json');
  if(req.method==='GET'&&req.url==='/api/tags')res.end(JSON.stringify(tags()));
  else if(req.method==='POST'&&req.url==='/api/chat'){
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.model,model);assert.equal(Object.hasOwn(body,'tools'),false);
    assert.ok(body.messages.some(m=>m.content===input));
    audit();res.end(JSON.stringify(reply(body.format?'{"disposition":"ANSWER_ONLY"}':answer)));
  }else{res.statusCode=500;res.end('{}');}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 let s,lock;
 try{
   lock=acquireMaintenanceLock({repoRoot:repo});s=openConversationStore({repoRoot:repo,engine,maintenanceLock:lock});
   const principal=p(),guard=createLocalTextGuard({model,digest,contextTokens:32768,verifyIsolation:()=>true,port:server.address().port});
   const ac=new AbortController();
   const store=revoked?{...s,commitTurn(...args){ac.abort();return s.commitTurn(...args);}}:s;
   const c=createAnswerOnlyCoordinator({store,guard}),issued=c.issueCreate(principal);
   noContent(issued.ticket);
   const out=await c.submit(principal,{kind:'create',ticket:issued.ticket,input},ac.signal);
   if(revoked){
    const own=s.readOwn(principal,issued.conversationId).turns[0];
    assert.equal(own.answer,null);assert.equal(own.state,'CANCELLED');assert.equal(out.state,'CANCELLED');noContent(JSON.stringify(out));
    for(const entry of fs.readdirSync(privateRoot,{withFileTypes:true})){if(entry.isFile()){const raw=fs.readFileSync(path.join(privateRoot,entry.name));assert.ok(outputNeedles.every(n=>!raw.includes(n)),'late output persisted before close');}}
   }else{assert.equal(out.state,'COMPLETED');assert.equal(out.answer,answer);}
   assert.equal(s.readOwn(principal,issued.conversationId).turns[0].input,input);
   noContent(JSON.stringify(c.lookup(principal,issued.conversationId,issued.requestId)));noContent(JSON.stringify(c.status(principal)));
   audit();s.close();s=null;
 }finally{
   if(s)s.close();lock?.release();for(const [k,v] of Object.entries(originals))fs[k]=v;
   await new Promise(resolve=>server.close(resolve));
 }
 function scan(dir){
   for(const e of fs.readdirSync(dir,{withFileTypes:true})){
    const f=path.join(dir,e.name);if(e.name.startsWith('trace.log.'))continue;
    if(within(f,privateRoot)){
     if(revoked){if(e.isDirectory())scan(f);else if(e.isFile()){const raw=fs.readFileSync(f);assert.ok(outputNeedles.every(n=>!raw.includes(n)),'late output persisted');}}
     continue;
    }
    if(e.isDirectory())scan(f);else if(e.isFile())noContent(fs.readFileSync(f));
   }
 }
 scan(root);for(const n of ['tmp','home','xdg','logs','dumps'])assert.deepEqual(fs.readdirSync(path.join(root,n)),[]);
 assert.ok(writes.size);if(engine==='sqlite')assert.ok([...native].some(f=>f.endsWith('/conversations.sqlite')));
 process.stdout.write(JSON.stringify({writes:[...writes].sort(),native:[...native].sort(),dumpDisabled:true}));
}
if(require.main===module&&process.argv.length===5&&['json','sqlite'].includes(process.argv[3])){
 const [, ,root,engine,mode]=process.argv;
 const run=['canary','revoked-canary'].includes(mode)?canary(root,engine,mode==='revoked-canary'):['pending','commit'].includes(mode)?crash(root,engine,mode):Promise.reject(new Error('fixture mode invalid'));
 run.catch(()=>{process.stderr.write('answer-only fixture failed\n');process.exitCode=1;});
}
