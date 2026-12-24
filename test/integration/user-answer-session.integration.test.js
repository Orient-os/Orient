'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {once}=require('node:events'),{execFileSync}=require('node:child_process');
async function exercise(){
 const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{once}=require('node:events');
 const {server,runtime,modelRouter}=require('./app.js');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port,route='/api/v1/user/chat/session',enabled=process.env.ORIENT_ANSWER_ONLY_ENABLED==='1';
 const cookie=r=>r.headers.get('set-cookie').split(';',1)[0];
 const post=(url,body,headers={})=>fetch(origin+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(body),redirect:'manual'});
 const get=(url,c,headers={})=>fetch(origin+url,{headers:{Cookie:c||'',...headers},redirect:'manual'});
 const password='fixture-user-passphrase-9X!';
 const ownerLogin=await post('/api/owner/login',{username:'Admin',password:process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD});
 assert.equal(ownerLogin.status,200);const ownerOld=cookie(ownerLogin),ownerToken=(await ownerLogin.json()).csrfToken;
 const rotation=await post('/api/owner/password',{password:'fixture-rotated-owner-8Z!',confirmPassword:'fixture-rotated-owner-8Z!'},{Cookie:ownerOld,'X-ORIENT-CSRF':ownerToken});
 assert.equal(rotation.status,200);const owner=cookie(rotation),ownerCsrf=(await rotation.json()).csrfToken;
 const users={};
 for(const name of ['FixtureUserA','FixtureUserB']){
  assert.equal((await post('/api/auth/register',{username:name,password})).status,201);
  const r=await post('/api/auth/login',{username:name,password});assert.equal(r.status,200);users[name]=cookie(r);
 }
 const a=users.FixtureUserA,b=users.FixtureUserB;
 let calls=0;
 for(const [target,methods] of [[runtime,['execute','resume','cancel']],[runtime.toolRegistry,['execute']],[modelRouter,['complete','completeStream']]]){
  for(const m of methods)if(typeof target?.[m]==='function'){const orig=target[m];target[m]=function(...args){calls++;return orig.apply(this,args);};}
 }
 const conv=path.join(process.cwd(),'data','agent','conversations-v2');assert.equal(fs.existsSync(conv),false);
 const first=await get(route,a);
 assert.equal(first.status,enabled?200:404);
 if(enabled){
  const aData=await first.json(),bData=await (await get(route,b)).json();
  assert.equal(aData.stage,'AUTH_ONLY');assert.equal(aData.answerReady,false);assert.notEqual(aData.sessionTag,bData.sessionTag);
  assert.equal((await get(route,owner)).status,401);assert.equal((await get(route,a+'; '+owner)).status,401);
  assert.equal((await get(route,a,{Origin:'https://external.invalid'})).status,403);
  assert.equal((await post(route,{}, {Cookie:a})).status,405);
  assert.equal((await get('/api/v1/user/chat/lookup',a)).status,404);
  const rotate=await post('/api/auth/password',{currentPassword:password,password:'fixture-new-user-pass-8X!',confirmPassword:'fixture-new-user-pass-8X!'},{Cookie:a});
  assert.equal(rotate.status,200);const next=cookie(rotate);assert.equal((await get(route,a)).status,401);
  const rotated=await (await get(route,next)).json();assert.notEqual(rotated.sessionTag,aData.sessionTag);
  // Real session invalidation by expiry without replacing the cookie.
  const now=Date.now;try{Date.now=()=>now()+9*60*60*1000;assert.equal((await get(route,b)).status,401);}finally{Date.now=now;}
  assert.equal((await get(route,b)).status,401);
  assert.equal((await post('/api/auth/logout',{}, {Cookie:next})).status,200);
  assert.equal((await get(route,next)).status,401);
 }else{
  assert.equal(require.cache[require.resolve('./src/interfaces/http/routes/user-answer-session.routes')],undefined);
  for(const p of [route,'/api/v1/user/chat/lookup','/api/v1/user/chat/turns'])assert.equal((await get(p,a)).status,404);
  assert.equal((await get('/user/chat/session',a)).status,200);
 }
 assert.equal(calls,0);assert.equal(fs.existsSync(conv),false);
 assert.equal((await get('/owner/chat/history',a)).status,401);
 process.kill(process.pid,'SIGTERM');
}
for(const mode of ['json','sqlite'])for(const flag of ['0','1']){
 test('actual app session ingress '+mode+' flag='+flag,{timeout:90000,skip:process.platform!=='linux'},async()=>{
  const source=path.resolve(__dirname,'../..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-2c-session-'));
  try{
   const project=path.join(root,'project');
   fs.cpSync(source,project,{recursive:true,filter(file){const top=path.relative(source,file).split(path.sep)[0];return !['.git','node_modules','data','.orient-data','coverage','artifacts'].includes(top)&&!top.startsWith('.env');}});
   if(fs.existsSync(path.join(source,'node_modules')))fs.symlinkSync(path.join(source,'node_modules'),path.join(project,'node_modules'),'junction');
   const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
   execFileSync(process.execPath,['-e','('+exercise.toString()+')().catch(e=>{console.error(e);process.exit(1);});'],{cwd:project,timeout:80000,maxBuffer:2*1024*1024,env:{...process.env,NODE_ENV:'test',ORIENT_TEST_COMPOSITION:'1',
    ORIENT_OWNER_BOOTSTRAP_PASSWORD:'fixture-bootstrap-owner-8Z!',ORIENT_OWNER_EMAIL:'answer-session-fixture@orient.invalid',
    ORIENT_DATA_DIR:path.join(project,'.orient-data'),ORIENT_ACTION_AUDIT_DIRECTORY:path.join(root,'audit'),
    ORIENT_ANSWER_ONLY_ENABLED:flag,ORIENT_PERSISTENCE:mode,ORIENT_PERSISTENCE_PROFILE:'local',ORIENT_PERSISTENCE_CAPABILITIES:'',
    ORIENT_TENANT_ID:'local',ORIENT_DATABASE_URL:'',DATABASE_URL:'',ORIENT_MODEL_PROVIDER:'none',ORIENT_ALLOW_UNSANDBOXED:'',ORIENT_BROWSER_RUNTIME_ORIGIN:'',HOST:'127.0.0.1',PORT:String(port)}});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
 });
}
