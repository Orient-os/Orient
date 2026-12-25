'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process'),{randomUUID}=require('node:crypto');
const {acquireMaintenanceLock,recoverMaintenanceLock,inspectMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const input='SYNTHETIC_LOCAL_NOT_READY_CRASH_TEXT';
const child=String.raw`
const fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
const [root,engine,phase,input,mode]=process.argv.slice(1);
const {acquireMaintenanceLock}=require('./src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('./src/infrastructure/persistence/conversations/conversation-store');
const {createPersistencePrincipal}=require('./src/core/security/persistence-principal');
const lock=acquireMaintenanceLock({repoRoot:root}),s=openConversationStore({repoRoot:root,engine,maintenanceLock:lock,schemaVersion:3});
const p=createPersistencePrincipal({tenantId:'local',userId:'v3-fixture',role:'user',sessionId:require('node:crypto').randomUUID()});
const t=s.issueCreate(p);
fs.writeSync(1,JSON.stringify({conversationId:t.conversationId,requestId:t.requestId})+'\n');
const kill=()=>process.kill(process.pid,'SIGKILL');
if(engine==='json'){
 const rename=fs.renameSync;
 fs.renameSync=function(from,to){
  const writing=/\.json\.tmp\./.test(from);
  if(writing&&phase==='before')kill();
  const result=rename.call(this,from,to);
  if(writing&&phase==='after')kill();
  return result;
 };
}else{
 const exec=DatabaseSync.prototype.exec;
 DatabaseSync.prototype.exec=function(sql){
  if(/^COMMIT;?$/.test(sql)&&phase==='before')kill();
  const result=exec.call(this,sql);
  if(/^COMMIT;?$/.test(sql)&&phase==='after')kill();
  return result;
 };
}
if(mode==='static')s.recordLocalStaticReply(p,'create',t.ticket,input,'ACTION');
else s.recordLocalNotReady(p,'create',t.ticket,input);
process.exit(8);
`;
for(const engine of ['json','sqlite'])for(const phase of ['before','after'])for(const mode of ['not-ready','static'])test(engine+' v3 SIGKILL '+phase+' atomic terminal commit '+mode,{skip:process.platform!=='linux'},()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-v3-crash-'));let lock,store;
 try{
  const sample=mode==='static'?'Book a hotel':input;
  const r=spawnSync(process.execPath,['-e',child,root,engine,phase,sample,mode],{cwd:path.resolve(__dirname,'../..'),encoding:'utf8',timeout:30000});
  assert.equal(r.error,undefined);assert.equal(r.signal,'SIGKILL',r.stderr);assert.equal(r.status,null);
  assert.ok(!r.stdout.includes(sample)&&!r.stderr.includes(sample));const ids=JSON.parse(r.stdout.trim());
  const lockFile=path.join(root,'data','agent','.orient-maintenance.lock');
  assert.equal(inspectMaintenanceLock(lockFile).state,'stale');
  assert.throws(()=>acquireMaintenanceLock({repoRoot:root}),{code:'BACKUP_MAINTENANCE_LOCK_STALE'});
  assert.equal(recoverMaintenanceLock({repoRoot:root,confirmation:'RECOVER-ORIENT-MAINTENANCE-LOCK',reason:'Synthetic process cutoff fixture'}).recovered,true);
  lock=acquireMaintenanceLock({repoRoot:root});store=openConversationStore({repoRoot:root,engine,maintenanceLock:lock,schemaVersion:3});
  const p=createPersistencePrincipal({tenantId:'local',userId:'v3-fixture',role:'user',sessionId:randomUUID()});
  // No PENDING is ever durable, and recovery has nothing to rewrite.
  assert.equal(store.reconcileOwn(p).reconciled,false);
  const found=store.lookupOwnRequest(p,ids.conversationId,ids.requestId);
  if(phase==='before'){
   assert.deepEqual(found,{state:'UNKNOWN',reserved:false});assert.equal(store.readOwn(p,ids.conversationId),null);
  }else{
   assert.equal(found.source,'LOCAL');
   const c=store.readOwn(p,ids.conversationId);assert.equal(c.turns.length,1);assert.equal(c.turns[0].input,sample);
   if(mode==='static'){
    assert.equal(found.state,'COMPLETED');assert.equal(found.failureCode,null);
    const expected='This answer-only path cannot perform actions or access files or services. I can help using the supplied text.';
    assert.equal(found.answer,expected);assert.equal(c.turns[0].answer,expected);
   }else{
    assert.equal(found.state,'FAILED');assert.equal(found.failureCode,'LOCAL_MODEL_NOT_READY');assert.equal(c.turns[0].answer,null);
   }
  }
  assert.equal(store.recordLocalNotReady(p,'create',store.issueCreate(p).ticket,'fresh deliberate request').state,'FAILED');
 }finally{store?.close();lock?.release();fs.rmSync(root,{recursive:true,force:true});}
});
