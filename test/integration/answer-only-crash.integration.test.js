'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process'),{randomUUID}=require('node:crypto');
const {acquireMaintenanceLock,recoverMaintenanceLock,inspectMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');
const child=path.resolve(__dirname,'../helpers/answer-only-fixture-child.js');
for(const engine of ['json','sqlite'])for(const mode of ['pending','commit']){
 test(engine+' answer-only actual SIGKILL '+mode,{skip:process.platform!=='linux'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-answer-crash-'));let lock,store;
  try{
   const r=spawnSync(process.execPath,[child,root,engine,mode],{encoding:'utf8',timeout:30000,shell:false});
   assert.equal(r.error,undefined);assert.equal(r.signal,'SIGKILL',r.stderr);assert.equal(r.status,null);
   assert.doesNotMatch(r.stdout+r.stderr,/SYNTHETIC_CRASH_(INPUT|ANSWER)/);
   const ids=JSON.parse(r.stdout);
   assert.equal(inspectMaintenanceLock(path.join(root,'data','agent','.orient-maintenance.lock')).state,'stale');
   assert.throws(()=>acquireMaintenanceLock({repoRoot:root}),{code:'BACKUP_MAINTENANCE_LOCK_STALE'});
   assert.equal(recoverMaintenanceLock({repoRoot:root,confirmation:'RECOVER-ORIENT-MAINTENANCE-LOCK',reason:'Synthetic answer-only process cutoff'}).recovered,true);
   lock=acquireMaintenanceLock({repoRoot:root});store=openConversationStore({repoRoot:root,engine,maintenanceLock:lock});
   const p=createPersistencePrincipal({tenantId:'synthetic',userId:'answer-a',role:'user',sessionId:randomUUID()});
   if(mode==='pending'){
    assert.throws(()=>store.lookupOwnRequest(p,ids.conversationId,ids.requestId),{code:'CONVERSATION_RECOVERY_REQUIRED'});
    assert.equal(store.reconcileOwn(p).reconciled,true);
    assert.equal(store.lookupOwnRequest(p,ids.conversationId,ids.requestId).state,'INDETERMINATE');
    assert.equal(store.readOwn(p,ids.conversationId).turns[0].answer,null);
   }else{
    assert.equal(store.lookupOwnRequest(p,ids.conversationId,ids.requestId).state,'COMPLETED');
    assert.equal(store.reconcileOwn(p).reconciled,false);
    assert.equal(store.readOwn(p,ids.conversationId).turns[0].answer,'SYNTHETIC_CRASH_ANSWER');
   }
   assert.equal(store.readOwn(p,ids.conversationId).turns.length,1);
  }finally{store?.close();lock?.release();fs.rmSync(root,{recursive:true,force:true});}
 });
}
