'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const {acquireMaintenanceLock,recoverMaintenanceLock,inspectMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');

const storeModule=path.resolve(__dirname,'../../src/infrastructure/persistence/conversations/conversation-store.js');
const lockModule=path.resolve(__dirname,'../../src/infrastructure/backup/maintenance-lock.js');
const principalModule=path.resolve(__dirname,'../../src/core/security/persistence-principal.js');
const INPUT='ORIENT_CRASH_INPUT_SYNTHETIC';
const ANSWER='ORIENT_CRASH_ANSWER_SYNTHETIC';
const principal=()=>createPersistencePrincipal({tenantId:'tenant-a',userId:'crash-a',role:'user',sessionId:randomUUID()});

const childSource=String.raw`
const fs=require('node:fs'), {DatabaseSync}=require('node:sqlite');
const [storeModule,lockModule,principalModule,root,engine,op,phase,requestJson]=process.argv.slice(1);
const {openConversationStore}=require(storeModule);
const {acquireMaintenanceLock}=require(lockModule);
const {createPersistencePrincipal}=require(principalModule);
const p=createPersistencePrincipal({tenantId:'tenant-a',userId:'crash-a',role:'user',sessionId:require('node:crypto').randomUUID()});
const lock=acquireMaintenanceLock({repoRoot:root});
const s=openConversationStore({repoRoot:root,engine,maintenanceLock:lock});
const request=JSON.parse(requestJson);
const issued=op==='recover'||op==='delete'?null:s.issueCreate(p);
const prior=op==='finish'?s.createAndReserve(p,issued.ticket,'ORIENT_CRASH_INPUT_SYNTHETIC'):null;
if(issued)fs.writeSync(1,JSON.stringify({conversationId:issued.conversationId,requestId:issued.requestId})+'\n');
function kill(){process.kill(process.pid,'SIGKILL');}
if(engine==='json'){
  if(phase==='before-file-sync'){
    const write=fs.writeFileSync;
    fs.writeFileSync=function(fd,...args){
      const result=write.call(this,fd,...args);
      if(typeof fd==='number'&&/\.json\.tmp\./.test(fs.readlinkSync('/proc/self/fd/'+fd)))kill();
      return result;
    };
  }else if(phase==='after-file-sync'){
    const sync=fs.fsyncSync;
    fs.fsyncSync=function(fd){
      const result=sync.call(this,fd);
      if(/\.json\.tmp\./.test(fs.readlinkSync('/proc/self/fd/'+fd)))kill();
      return result;
    };
  }else if(phase==='after-rename'){
    const rename=fs.renameSync;
    fs.renameSync=function(from,to){
      const result=rename.call(this,from,to);
      if(/\.json\.tmp\./.test(from))kill();
      return result;
    };
  }else if(phase==='after-dir-sync'){
    const rename=fs.renameSync,sync=fs.fsyncSync;
    let renamed=false;
    fs.renameSync=function(from,to){const r=rename.call(this,from,to);if(/\.json\.tmp\./.test(from))renamed=true;return r;};
    fs.fsyncSync=function(fd){const r=sync.call(this,fd);if(renamed&&fs.fstatSync(fd).isDirectory())kill();return r;};
  }
}else{
  let commits=0;
  const exec=DatabaseSync.prototype.exec;
  const target=1;
  DatabaseSync.prototype.exec=function(sql){
    const candidate=/^COMMIT;?$/.test(sql)&&++commits===target;
    if(candidate&&phase==='before-commit')kill();
    const result=exec.call(this,sql);
    if(candidate&&phase==='after-commit')kill();
    return result;
  };
}
if(op==='reserve')s.createAndReserve(p,issued.ticket,'ORIENT_CRASH_INPUT_SYNTHETIC');
else if(op==='finish')s.commitTurn(p,{conversationId:prior.conversationId,turnId:prior.turnId,attemptId:prior.attemptId,
 generation:prior.generation,conversationGeneration:prior.conversationGeneration,answer:'ORIENT_CRASH_ANSWER_SYNTHETIC'});
else if(op==='recover')s.reconcileOwn(p);
else if(op==='delete')s.deleteOwnConversation(p,request.conversationId);
else process.exit(9);
if(phase==='after-return')kill();
// If the intended crash hook was not reached, exit with a distinct code.
process.exit(8);
`;
function crash(root,engine,op,phase,request) {
  const result=spawnSync(process.execPath,['-e',childSource,storeModule,lockModule,principalModule,root,engine,op,phase,JSON.stringify(request)],
    {encoding:'utf8',timeout:30000});
  assert.equal(result.error,undefined);
  assert.equal(result.signal,'SIGKILL',result.stderr);
  assert.equal(result.status,null);
  // No conversation content in either diagnostic stream.
  assert.ok(!result.stdout.includes(INPUT)&&!result.stderr.includes(INPUT)&&!result.stdout.includes(ANSWER)&&!result.stderr.includes(ANSWER));
  const lockFile=path.join(root,'data','agent','.orient-maintenance.lock');
  assert.equal(inspectMaintenanceLock(lockFile).state,'stale');
  assert.throws(()=>acquireMaintenanceLock({repoRoot:root}),{code:'BACKUP_MAINTENANCE_LOCK_STALE'});
  assert.equal(recoverMaintenanceLock({repoRoot:root,confirmation:'RECOVER-ORIENT-MAINTENANCE-LOCK',
    reason:'Synthetic SIGKILL boundary in isolated test fixture'}).recovered,true);
  return result.stdout.trim()?JSON.parse(result.stdout):null;
}
function run(root,engine,fn) {
  const lock=acquireMaintenanceLock({repoRoot:root});
  let store;
  try{store=openConversationStore({repoRoot:root,engine,maintenanceLock:lock});return fn(store);}
  finally{if(store)store.close();lock.release();}
}
function stored(root,engine,p){
  const dir=path.join(root,'data','agent','conversations-v2');
  if(engine==='json'){
    const id=createHash('sha256').update(JSON.stringify([p.tenantId,p.userId])).digest('hex');
    return JSON.parse(fs.readFileSync(path.join(dir,id+'.json'),'utf8'));
  }
  const db=new DatabaseSync(path.join(dir,'conversations.sqlite'),{readOnly:true});
  try{return JSON.parse(db.prepare('SELECT payload FROM conversation_aggregates WHERE tenant_id=? AND user_id=?').get(p.tenantId,p.userId).payload);}
  finally{db.close();}
}
function checkTemps(root) {
  assert.equal(fs.readdirSync(path.join(root,'data','agent','conversations-v2')).filter(n=>n.includes('.tmp.')).length,0);
}
for(const engine of ['json','sqlite']){
  const before=engine==='json'?['before-file-sync','after-file-sync']:['before-commit'];
  const after=engine==='json'?['after-rename','after-dir-sync','after-return']:['after-commit','after-return'];
  for(const [phase,committed] of [...before.map(p=>[p,false]),...after.map(p=>[p,true])]){
    for(const op of ['reserve','finish']){
      test(engine+' actual SIGKILL '+op+' '+phase,{skip:process.platform!=='linux'},()=>{
        const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-conversation-crash-')), p=principal();
        try{
          const request=crash(root,engine,op,phase,{});
          run(root,engine,store=>{
            store.reconcileOwn(p);
            const conversation=store.readOwn(p,request.conversationId);
            if(op==='reserve'&&!committed){
              assert.equal(conversation,null);
              assert.equal(store.lookupOwnRequest(p,request.conversationId,request.requestId).state,'UNKNOWN');
              const issued=store.issueCreate(p);
              const fresh=store.createAndReserve(p,issued.ticket,INPUT);
              assert.notEqual(fresh.requestId,request.requestId);
              assert.notEqual(fresh.conversationId,request.conversationId);
              assert.throws(()=>store.createAndReserve(p,issued.ticket,INPUT),{code:'CONVERSATION_TICKET_USED'});
            }else{
              assert.equal(conversation.turns.length,1);
              const turn=conversation.turns[0];
              const state=op==='finish'&&committed?'COMPLETED':'INDETERMINATE';
              assert.equal(turn.state,state);
              assert.equal(turn.input,INPUT);
              assert.equal(turn.answer,state==='COMPLETED'?ANSWER:null);
              assert.equal(stored(root,engine,p).conversations.find(c=>c.id===request.conversationId).turns[0].reservedBytes,0);
              const replay=store.lookupOwnRequest(p,request.conversationId,request.requestId);
              assert.equal(replay.reserved,false);
              assert.equal(replay.turnId,turn.id);
              assert.equal(replay.state,state);
              assert.equal(store.readOwn(p,request.conversationId).turns.length,1);
            }
          });
          checkTemps(root);
        }finally{fs.rmSync(root,{recursive:true,force:true});}
      });
    }
  }
  test(engine+' actual SIGKILL during recovery is repeatable without dispatch',{skip:process.platform!=='linux'},()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-recover-crash-'));
    try{
      const request=crash(root,engine,'reserve','after-return',{});
      crash(root,engine,'recover',engine==='json'?'after-file-sync':'before-commit',request);
      run(root,engine,store=>{
        const p=principal();store.reconcileOwn(p);const turn=store.readOwn(p,request.conversationId).turns[0];
        assert.equal(turn.state,'INDETERMINATE');
        assert.equal(turn.answer,null);
        assert.equal(store.lookupOwnRequest(p,request.conversationId,request.requestId).reserved,false);
      });
      checkTemps(root);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });
}

for(const engine of ['json','sqlite']){
  for(const committed of [false,true]){
    const phase=engine==='json'?(committed?'after-rename':'after-file-sync'):(committed?'after-commit':'before-commit');
    test(engine+' actual SIGKILL delete '+phase,{skip:process.platform!=='linux'},()=>{
      const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-delete-crash-')),p=principal();
      try {
        let A,B;
        run(root,engine,s=>{
          A=s.issueCreate(p);const a=s.createAndReserve(p,A.ticket,INPUT);
          s.commitTurn(p,{conversationId:a.conversationId,turnId:a.turnId,attemptId:a.attemptId,generation:a.generation,conversationGeneration:a.conversationGeneration,answer:ANSWER});
          B=s.issueCreate(p);const b=s.createAndReserve(p,B.ticket,'synthetic B');
          s.commitTurn(p,{conversationId:b.conversationId,turnId:b.turnId,attemptId:b.attemptId,generation:b.generation,conversationGeneration:b.conversationGeneration,answer:'synthetic B response'});
        });
        const before=stored(root,engine,p);
        crash(root,engine,'delete',phase,{conversationId:A.conversationId});
        run(root,engine,s=>{
          s.reconcileOwn(p);
          assert.equal(s.readOwn(p,A.conversationId)===null,committed);
          const after=stored(root,engine,p);
          assert.equal(after.createEpoch,before.createEpoch+(committed?1:0));
          assert.equal(after.revision,before.revision+(committed?1:0));
          assert.equal(s.readOwn(p,B.conversationId).turns[0].state,'COMPLETED');
          assert.throws(()=>s.createAndReserve(p,A.ticket,INPUT),{code:'CONVERSATION_TICKET_INVALID'});
          if(!committed)s.deleteOwnConversation(p,A.conversationId);
          assert.equal(s.lookupOwnRequest(p,A.conversationId,A.requestId).state,'UNKNOWN');
          assert.equal(s.exportOwn(p).conversations.length,1);
        });
        checkTemps(root);
      }finally{fs.rmSync(root,{recursive:true,force:true});}
    });
  }
}
