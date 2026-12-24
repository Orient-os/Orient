'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');

function seedConversation(repoRoot,engine,tenantId){
  const root=path.join(repoRoot,'data','agent','conversations-v2');
  const lock=acquireMaintenanceLock({repoRoot});
  let store;
  const input='DATA_CANARY_INPUT_'+randomUUID(),answer='DATA_CANARY_ANSWER_'+randomUUID();
  try{
    store=openConversationStore({repoRoot,engine,maintenanceLock:lock});
    const p=createPersistencePrincipal({tenantId,userId:'synthetic-a',role:'user',sessionId:randomUUID()});
    const q=createPersistencePrincipal({tenantId,userId:'synthetic-b',role:'user',sessionId:randomUUID()});
    const r=store.createAndReserve(p,store.issueCreate(p).ticket,input);
    store.commitTurn(p,{conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,
      generation:r.generation,conversationGeneration:r.conversationGeneration,answer});
    if(store.readOwn(q,r.conversationId)!==null)throw new Error('Conversation scope violation');
  }finally{if(store)store.close();lock.release();}
  // Retired root is a synthetic opaque legacy artifact; owner backup must
  // leave both roots untouched, including when no v1 migration is supported.
  const legacyRoot=path.join(repoRoot,'data','agent','conversations-v1');
  fs.mkdirSync(legacyRoot,{mode:0o700});
  fs.writeFileSync(path.join(legacyRoot,'engine'),engine+'\n',{mode:0o600});
  fs.writeFileSync(path.join(legacyRoot,engine==='json'?'legacy.json':'conversations.sqlite'),JSON.stringify({schemaVersion:1,input,answer}),{mode:0o600});
  const snapshot=()=>Object.fromEntries([root,legacyRoot].flatMap(dir=>fs.readdirSync(dir).sort().map(name=>
    [path.basename(dir)+'/'+name,createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex')])));
  return {root,legacyRoot,input,answer,snapshot};
}
function assertNoCanary(assert,root,canaries,excludedRoots=[]){
  for(const entry of fs.readdirSync(root,{withFileTypes:true})){
    const file=path.join(root,entry.name);
    if(excludedRoots.includes(file))continue;
    if(entry.isDirectory())assertNoCanary(assert,file,canaries,excludedRoots);
    else if(entry.isFile()){
      const bytes=fs.readFileSync(file);
      for(const canary of canaries)assert.ok(!bytes.includes(canary),'synthetic canary escaped to '+entry.name);
    }
  }
}
module.exports={seedConversation,assertNoCanary};
