'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');
const { acquireMaintenanceLock } = require('../../../src/infrastructure/backup/maintenance-lock');

function identity(userId, tenantId = 'tenant-a', role = 'user') {
  return createPersistencePrincipal({ tenantId, userId, role, sessionId: randomUUID() });
}
const a = identity('a'), b = identity('b'), otherTenant = identity('a', 'tenant-b'), owner = identity('a', 'tenant-a', 'owner');
const rootPath = root => path.join(root, 'data', 'agent', 'conversations-v2');
const jsonPath = (root, principal) => path.join(rootPath(root),
  createHash('sha256').update(JSON.stringify([principal.tenantId, principal.userId])).digest('hex') + '.json');
const sqlitePath = root => path.join(rootPath(root), 'conversations.sqlite');
const codes = code => error => error.code === code;
function withStore(engine, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-conversation-'));
  let lock, store;
  try {
    const { openConversationStore } = require('../../../src/infrastructure/persistence/conversations/conversation-store');
    lock = acquireMaintenanceLock({repoRoot:root});
    const open = (options = {}) => openConversationStore({ engine, repoRoot:root, maintenanceLock:lock, ...options });
    store = open();
    return run({ root, lock, get store(){return store;}, reopen(options) {store.close(); store=open(options);return store;} });
  } finally {
    if (store) store.close();
    if (lock) lock.release();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
function request(input = '  نصّ\nexact\t🙂  ', overrides = {}) {
  return { input, ...overrides };
}
function reserve(store,principal,req) {
  const append=req.conversationId!==undefined;
  const issued=append?store.issueAppend(principal,req.conversationId):store.issueCreate(principal);
  Object.assign(req,issued);
  return (append?store.appendAndReserve:store.createAndReserve)(principal,issued.ticket,req.input);
}
function lookup(store,principal,req){return store.lookupOwnRequest(principal,req.conversationId,req.requestId);}
function completion(reservation, answer='  ردّ\n🙂  ') {
  return { conversationId:reservation.conversationId, turnId:reservation.turnId, attemptId:reservation.attemptId,
    generation:reservation.generation, conversationGeneration:reservation.conversationGeneration, answer };
}
function turn(store, principal, id) {
  return store.readOwn(principal,id)?.turns.at(-1);
}
function getContent(root, engine, principal) {
  if (engine==='json') return JSON.parse(fs.readFileSync(jsonPath(root,principal),'utf8'));
  const db=new DatabaseSync(sqlitePath(root),{readOnly:true});
  try {return JSON.parse(db.prepare('SELECT payload FROM conversation_aggregates WHERE tenant_id=? AND user_id=?').get(principal.tenantId,principal.userId).payload);}
  finally {db.close();}
}
for (const engine of ['json','sqlite']) {
  const t=(name, fn)=>test(engine+': '+name,{skip:process.platform!=='linux'},()=>withStore(engine,fn));
  t('persist exact text and terminal answer together; recover across reopen', ({store,root,reopen})=>{
    const req=request();
    const reservation=reserve(store,a,req);
    assert.equal(reservation.reserved,true);
    assert.equal(reservation.state,'PENDING');
    assert.equal(turn(store,a,req.conversationId).input,req.input);
    assert.equal(turn(store,a,req.conversationId).answer,null);
    const result=store.commitTurn(a,completion(reservation));
    assert.equal(result.state,'COMPLETED');
    assert.equal(result.reserved,false);
    const next=reopen();
    const saved=turn(next,a,req.conversationId);
    assert.equal(saved.input,req.input);
    assert.equal(saved.answer,completion(reservation).answer);
    assert.equal(getContent(root,engine,a).conversations[0].turns[0].reservedBytes,0);
    assert.equal(saved.state,'COMPLETED');
    assert.equal(getContent(root,engine,a).conversations.length,1);
    assert.equal(lookup(next,a,req).reserved,false);
    assert.equal(lookup(next,a,req).turnId,reservation.turnId);
  });
  t('own scope only, foreign is missing; no writes on denied principal or completion', ({store,root})=>{
    const req=request(), res=reserve(store,a,req);
    const before=getContent(root,engine,a);
    for (const p of [b,otherTenant]) {
      assert.equal(store.readOwn(p,req.conversationId),null);
      assert.throws(()=>store.commitTurn(p,completion(res)),codes('CONVERSATION_NOT_FOUND'));
    }
    for (const p of [owner,{...a},null]) {
      assert.throws(()=>store.readOwn(p,req.conversationId),codes('CONVERSATION_PRINCIPAL_REQUIRED'));
      assert.throws(()=>reserve(store,p,req),codes('CONVERSATION_PRINCIPAL_REQUIRED'));
    }
    assert.deepEqual(getContent(root,engine,a),before);
    assert.deepEqual(store.listOwn(b).conversations,[]);
    assert.deepEqual(store.listOwn(otherTenant).conversations,[]);
  });
  t('same request replay never redispatches and collisions fail; one pending per user',({store,root})=>{
    const req=request(), res=reserve(store,a,req);
    const before=getContent(root,engine,a);
    assert.throws(()=>store.createAndReserve(a,req.ticket,req.input),codes('CONVERSATION_TICKET_USED'));
    assert.equal(lookup(store,a,req).turnId,res.turnId);
    assert.throws(()=>store.createAndReserve(b,req.ticket,req.input),codes('CONVERSATION_TICKET_INVALID'));
    assert.throws(()=>store.appendAndReserve(a,req.ticket,req.input),codes('CONVERSATION_TICKET_INVALID'));
    assert.throws(()=>reserve(store,a,request()),codes('CONVERSATION_BUSY'));
    assert.deepEqual(getContent(root,engine,a),before);
    assert.equal(reserve(store,b,request(req.input)).reserved,true);
  });
  t('terminal guard, malformed UTF-16 and boundaries never mutate',({store,root})=>{
    for(const input of ['\ud800','x'.repeat(4001)]) {
      assert.throws(()=>reserve(store,a,request(input)),codes('CONVERSATION_INPUT_INVALID'));
    }
    assert.deepEqual(store.listOwn(a).conversations,[]);
    const req=request('\u0001'.repeat(4000)),res=reserve(store,a,req);
    let before=getContent(root,engine,a);
    assert.throws(()=>store.commitTurn(a,completion(res,'x'.repeat(12001))),codes('CONVERSATION_ANSWER_INVALID'));
    assert.throws(()=>store.commitTurn(a,{...completion(res),attemptId:randomUUID()}),codes('CONVERSATION_TURN_CONFLICT'));
    assert.deepEqual(getContent(root,engine,a),before);
    store.commitTurn(a,completion(res,'\u0001'.repeat(12000)));
    before=getContent(root,engine,a);
    assert.throws(()=>store.commitTurn(a,completion(res)),codes('CONVERSATION_TURN_CONFLICT'));
    assert.deepEqual(getContent(root,engine,a),before);
  });
  t('restart makes pending indeterminate; replay does not reserve; late result refused',({store,reopen,root})=>{
    const req=request(),res=reserve(store,a,req);
    const next=reopen();
    assert.throws(()=>next.readOwn(a,req.conversationId),codes('CONVERSATION_RECOVERY_REQUIRED'));
    next.reconcileOwn(a);
    const saved=turn(next,a,req.conversationId);
    assert.equal(saved.state,'INDETERMINATE');
    assert.equal(saved.answer,null);
    assert.equal(getContent(root,engine,a).conversations[0].turns[0].reservedBytes,0);
    assert.equal(lookup(next,a,req).state,'INDETERMINATE');
    assert.equal(lookup(next,a,req).reserved,false);
    assert.throws(()=>next.commitTurn(a,completion(res)),codes('CONVERSATION_TURN_CONFLICT'));
    assert.equal(reserve(next,a,request()).reserved,true);
  });
  t('cancel and fail are atomic terminal transitions and reject late completion',({store})=>{
    const req=request(), res=reserve(store,a,req);
    const {answer,...fence}=completion(res);
    store.cancelTurn(a,fence);
    assert.equal(turn(store,a,req.conversationId).state,'CANCELLED');
    assert.throws(()=>store.commitTurn(a,completion(res)),codes('CONVERSATION_TURN_CONFLICT'));
    const newer=reserve(store,a,request());
    const {answer:ignored,...fence2}=completion(newer);
    assert.throws(()=>store.failTurn(a,{...fence2,failureCode:'raw text'}),codes('CONVERSATION_FAILURE_INVALID'));
    store.failTurn(a,{...fence2,failureCode:'ANSWER_UNAVAILABLE'});
    assert.equal(turn(store,a,newer.conversationId).state,'FAILED');
  });
  t('unsupported schema payload refused without reinitialization',({store,root,reopen})=>{
    const req=request(),r=reserve(store,a,req);
    store.commitTurn(a,completion(r));
    store.close();
    const payload=getContent(root,engine,a);payload.schemaVersion=3;
    const raw=JSON.stringify(payload);
    if(engine==='json')fs.writeFileSync(jsonPath(root,a),raw);
    else {
      const db=new DatabaseSync(sqlitePath(root));
      try{db.prepare('UPDATE conversation_aggregates SET payload=? WHERE tenant_id=? AND user_id=?').run(raw,a.tenantId,a.userId);}
      finally{db.close();}
    }
    const next=reopen();
    assert.throws(()=>next.readOwn(a,req.conversationId),codes('CONVERSATION_SCHEMA_UNSUPPORTED'));
    assert.throws(()=>reserve(next,a,request()),codes('CONVERSATION_SCHEMA_UNSUPPORTED'));
    assert.deepEqual(getContent(root,engine,a),payload);
  });
  t('physical write refusal does not acknowledge an undurable answer',({store,root,reopen})=>{
    const req=request(),r=reserve(store,a,req);
    const next=reopen(); next.reconcileOwn(a); // explicitly reconcile interrupted, then a new turn
    const fresh=request(), reservation=reserve(next,a,fresh);
    assert.equal(turn(next,a,req.conversationId).state,'INDETERMINATE');
    // Intercept the actual filesystem/database method only in this test, never a production hook.
    const original=engine==='json'?fs.fsyncSync:DatabaseSync.prototype.exec;
    const injected=Object.assign(new Error('synthetic I/O refusal'),{code:engine==='json'?'ENOSPC':'SQLITE_FULL'});
    let triggered=false, commits=0;
    try {
      if(engine==='json')fs.fsyncSync=function(fd){
        if(!triggered && fs.readlinkSync('/proc/self/fd/'+fd).includes('.tmp.')){triggered=true;throw injected;}
        return original.call(this,fd);
      };
      else DatabaseSync.prototype.exec=function(sql){
        if(/^COMMIT;?$/.test(sql) && ++commits===1){triggered=true;throw injected;}
        return original.call(this,sql);
      };
      assert.throws(()=>next.commitTurn(a,completion(reservation)),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
      assert.equal(triggered,true);
    } finally {
      if(engine==='json')fs.fsyncSync=original;
      else DatabaseSync.prototype.exec=original;
    }
    assert.equal(getContent(root,engine,a).conversations.find(c=>c.id===fresh.conversationId).turns[0].answer,null);
    const recovered=reopen();recovered.reconcileOwn(a);
    assert.equal(turn(recovered,a,fresh.conversationId).state,'INDETERMINATE');
    assert.equal(lookup(recovered,a,fresh).reserved,false);
  });
}

for (const engine of ['json','sqlite']) {
  const t=(name,fn)=>test(engine+': '+name,{skip:process.platform!=='linux'},()=>withStore(engine,fn));
  t('ambiguous commit is not retried or acknowledged; durable completion recovered',({store,root,reopen})=>{
    const req=request(), res=reserve(store,a,req), answer=completion(res);
    const original=engine==='json'?fs.renameSync:DatabaseSync.prototype.exec;
    let triggered=false,commits=0;
    try {
      if(engine==='json')fs.renameSync=function(from,to){
        const result=original.call(this,from,to);
        if(to===jsonPath(root,a)){triggered=true;throw Object.assign(new Error('synthetic'),{code:'EIO'});}
        return result;
      };
      else DatabaseSync.prototype.exec=function(sql){
        const result=original.call(this,sql);
        if(/^COMMIT;?$/.test(sql)&&++commits===1){triggered=true;throw Object.assign(new Error('synthetic'),{code:'SQLITE_IOERR'});}
        return result;
      };
      assert.throws(()=>store.commitTurn(a,answer),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
      assert.equal(triggered,true);
    } finally {
      if(engine==='json')fs.renameSync=original;
      else DatabaseSync.prototype.exec=original;
    }
    assert.throws(()=>store.commitTurn(a,answer),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    const next=reopen();
    assert.equal(turn(next,a,req.conversationId).state,'COMPLETED');
    assert.equal(turn(next,a,req.conversationId).answer,answer.answer);
    assert.equal(lookup(next,a,req).reserved,false);
  });

  t('near quota reservation accounts for worst-case escaping; no silent deletion',({store,root,reopen})=>{
    const first=request(),r=reserve(store,a,first);store.commitTurn(a,completion(r));
    const record=getContent(root,engine,a);
    // Bounded synthetic history seed only; adapter actions below are real.
    const c=record.conversations[0], template=c.turns[0];
    const quota=8*1024*1024, worst=6*12000+512;
    function bytes(){return Buffer.byteLength(JSON.stringify(record),'utf8');}
    while(bytes()<quota-worst-100000){
      c.turns.push({...template,id:randomUUID(),requestId:randomUUID(),attemptId:randomUUID(),
        input:'\u0001'.repeat(4000),answer:'\u0002'.repeat(12000)});
    }
    // Fill with valid bounded turns. The last turn varies the answer size by
    // one ASCII byte so the remaining capacity can be precisely controlled.
    const tail={...template,id:randomUUID(),requestId:randomUUID(),attemptId:randomUUID(),input:'x',answer:''};
    c.turns.push(tail);
    let remaining=quota-worst-1200-bytes();
    if(remaining>12000){
      const escaped=Math.min(10000,Math.floor(remaining/6));
      tail.answer='\u0001'.repeat(escaped);
      remaining=quota-worst-1200-bytes();
    }
    assert.ok(remaining>=0);
    tail.answer+='x'.repeat(Math.min(12000-tail.answer.length,remaining));
    // Fill any residual with smaller valid input/answer pairs.
    while(quota-worst-1200-bytes()>1000){
      const item={...template,id:randomUUID(),requestId:randomUUID(),attemptId:randomUUID(),input:'x',answer:''};
      c.turns.push(item);
      const gap=quota-worst-1200-bytes();
      if(gap<0){c.turns.pop();break;}
      const n=Math.min(12000,Math.floor(gap/6));item.answer='\u0001'.repeat(n)+'x'.repeat(Math.min(12000-n,gap-6*n));
    }
    assert.ok(bytes()<=quota-worst-1200 && bytes()>quota-worst-3000);
    record.revision=c.turns.length*2;
    const priorCount=c.turns.length;
    store.close();
    const raw=JSON.stringify(record);
    if(engine==='json')fs.writeFileSync(jsonPath(root,a),raw);
    else {
      const db=new DatabaseSync(sqlitePath(root));
      try{db.prepare('UPDATE conversation_aggregates SET revision=?,payload=? WHERE tenant_id=? AND user_id=?').run(record.revision,raw,a.tenantId,a.userId);}
      finally{db.close();}
    }
    const next=reopen();
    const bRequest=request('other account'),bReserve=reserve(next,b,bRequest);
    const req=request('x',{conversationId:first.conversationId});
    let peak=0, original=fs.renameSync;
    const started=performance.now();
    try {
      if(engine==='json')fs.renameSync=function(from,to){
        if(to===jsonPath(root,a))peak=Math.max(peak,fs.statSync(from).size+fs.statSync(to).size);
        return original.call(this,from,to);
      };
      const reserved=reserve(next,a,req);
      const reserveMs=performance.now()-started;
      const outstanding=getContent(root,engine,a);
      assert.ok(Buffer.byteLength(JSON.stringify(outstanding),'utf8')+
        outstanding.conversations[0].turns.at(-1).reservedBytes<=quota);
      const finishStart=performance.now();
      next.commitTurn(a,completion(reserved,'\u0001'.repeat(12000)));
      console.log(engine+' synthetic reserve_ms='+reserveMs.toFixed(2)+' finish_ms='+(performance.now()-finishStart).toFixed(2));
      if(engine==='json')assert.ok(peak>quota&&peak<=2*quota);
    } finally {fs.renameSync=original;}
    const before=getContent(root,engine,a);
    assert.equal(before.conversations[0].turns.length,priorCount+1);
    assert.throws(()=>reserve(next,a,request('x')),codes('CONVERSATION_QUOTA_EXCEEDED'));
    assert.deepEqual(getContent(root,engine,a),before);
    assert.equal(turn(next,b,bRequest.conversationId).state,'PENDING');
    next.commitTurn(b,completion(bReserve));
    assert.equal(turn(next,b,bRequest.conversationId).state,'COMPLETED');
  });

  t('lock must be genuine, single runtime instance and adapter marker cannot be changed',({store,root,lock,reopen})=>{
    const {openConversationStore}=require('../../../src/infrastructure/persistence/conversations/conversation-store');
    const fake={supported:true,owner:{kind:'runtime'},lockPath:path.join(root,'data','agent','.orient-maintenance.lock')};
    assert.throws(()=>openConversationStore({engine,repoRoot:root,maintenanceLock:fake}),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    assert.throws(()=>acquireMaintenanceLock({repoRoot:root}),codes('BACKUP_IN_PROGRESS'));
    assert.throws(()=>openConversationStore({engine,repoRoot:root,maintenanceLock:lock}),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    const req=request(),r=reserve(store,a,req);
    assert.equal(r.state,'PENDING');
    store.close();
    const alternate=engine==='json'?'sqlite':'json';
    assert.throws(()=>openConversationStore({engine:alternate,repoRoot:root,maintenanceLock:lock}),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    const next=reopen();next.reconcileOwn(a);assert.equal(turn(next,a,req.conversationId).state,'INDETERMINATE');
  });
}

test('SQLite reader retention is bounded by measured scratch workload; normal checkpoint after reader releases',
  {skip:process.platform!=='linux'},()=>withStore('sqlite',({store,root})=>{
    const file=sqlitePath(root);
    const first=request('test A'), r=reserve(store,a,first);
    store.commitTurn(a,completion(r));
    const reader=new DatabaseSync(file,{readOnly:true});
    const maintenance=new DatabaseSync(file);
    try {
      reader.exec('BEGIN;');
      const old=reader.prepare('SELECT revision FROM conversation_aggregates WHERE tenant_id=? AND user_id=?').get(a.tenantId,a.userId);
      const initial=fs.statSync(file).size;
      const bRequest=request('\u0001'.repeat(4000)), bReserve=reserve(store,b,bRequest);
      store.commitTurn(b,completion(bReserve,'\u0001'.repeat(12000)));
      const now=reader.prepare('SELECT revision FROM conversation_aggregates WHERE tenant_id=? AND user_id=?').get(a.tenantId,a.userId);
      assert.deepEqual(now,old);
      const wal=fs.statSync(file+'-wal').size;
      console.log('sqlite bounded reader workload db_initial='+initial+' wal_peak='+wal);
      // Two writes to at most 8MiB per account; allow two payload rewrites per
      // write and fixed page/header/index overhead, never exact timing/size.
      assert.ok(wal>0&&wal<=4*(8*1024*1024+1024*1024));
      const held=maintenance.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      assert.ok(held.log>held.checkpointed);
      reader.exec('COMMIT;');
      const checkpoint=maintenance.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(checkpoint.busy,0);
      assert.equal(fs.statSync(file+'-wal').size,0);
      assert.equal(turn(store,b,bRequest.conversationId).state,'COMPLETED');
    } finally {reader.close();maintenance.close();}
  }));

test('platform feature refusal precedes storage access (simulated platform, not device acceptance)',()=>{
  const {spawnSync}=require('node:child_process');
  const source="Object.defineProperty(process,'platform',{value:'win32'});"+
    "try{require(process.argv[1]).openConversationStore({engine:'json',repoRoot:'/not-a-root'});process.exitCode=2}"+
    "catch(e){process.stdout.write(e.code);process.exitCode=e.code==='CONVERSATION_PLATFORM_UNSUPPORTED'?0:3}";
  const r=spawnSync(process.execPath,['-e',source,path.resolve(__dirname,
    '../../../src/infrastructure/persistence/conversations/conversation-store.js')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);assert.equal(r.stdout,'CONVERSATION_PLATFORM_UNSUPPORTED');
});

for(const engine of ['json','sqlite']){
  test(engine+': lock release invalidates existing store without writing', {skip:process.platform!=='linux'},()=>{
    withStore(engine,({store,root,lock})=>{
      const req=request(),r=reserve(store,a,req),before=getContent(root,engine,a);
      lock.release();
      assert.throws(()=>store.commitTurn(a,completion(r)),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
      assert.deepEqual(getContent(root,engine,a),before);
    });
  });
}

test('JSON rejects symlink and hardlink scope files and does not touch targets',
  {skip:process.platform!=='linux'},()=>withStore('json',({store,root,reopen})=>{
    const req=request(),r=reserve(store,a,req);store.commitTurn(a,completion(r));
    const file=jsonPath(root,a),other=path.join(root,'other.json');
    const before=fs.readFileSync(file);
    store.close();fs.renameSync(file,other);fs.symlinkSync(other,file);
    let next=reopen();
    assert.throws(()=>next.readOwn(a,req.conversationId),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    assert.deepEqual(fs.readFileSync(other),before);
    next.close();fs.unlinkSync(file);fs.linkSync(other,file);
    next=reopen();
    assert.throws(()=>next.readOwn(a,req.conversationId),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    assert.deepEqual(fs.readFileSync(other),before);
  }));

test('SQLite refuses future schema, symlink database and missing canonical with sidecar',
  {skip:process.platform!=='linux'},()=>withStore('sqlite',({store,root,reopen})=>{
    const req=request(),r=reserve(store,a,req);store.commitTurn(a,completion(r));store.close();
    const file=sqlitePath(root),db=new DatabaseSync(file);
    db.exec('PRAGMA user_version=3;');db.close();
    const future=fs.readFileSync(file);
    assert.throws(()=>reopen(),codes('CONVERSATION_SCHEMA_UNSUPPORTED'));
    assert.deepEqual(fs.readFileSync(file),future);
    const other=path.join(root,'other.sqlite');
    fs.renameSync(file,other);fs.symlinkSync(other,file);
    assert.throws(()=>reopen(),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    assert.deepEqual(fs.readFileSync(other),future);
    fs.unlinkSync(file);fs.writeFileSync(file+'-wal','synthetic orphan',{mode:0o600});
    assert.throws(()=>reopen(),codes('CONVERSATION_STORAGE_UNAVAILABLE'));
    assert.equal(fs.existsSync(file),false);
    assert.equal(fs.readFileSync(file+'-wal','utf8'),'synthetic orphan');
  }));

for(const engine of ['json','sqlite']){
  test(engine+': concurrently queued requests reserve once; content stays in private storage',
    {skip:process.platform!=='linux'},async()=>{
      const {openConversationStore}=require('../../../src/infrastructure/persistence/conversations/conversation-store');
      const {assertNoCanary}=require('../../helpers/conversation-backup-fixture');
      const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-conversation-queued-'));
      const lock=acquireMaintenanceLock({repoRoot:root});
      let store;
      const input='PRIVATE_INPUT_'+randomUUID(),answer='PRIVATE_ANSWER_'+randomUUID();
      try {
        store=openConversationStore({engine,repoRoot:root,maintenanceLock:lock});
        const req=store.issueCreate(a),other=store.issueCreate(a);
        const results=await Promise.allSettled([
          Promise.resolve().then(()=>store.createAndReserve(a,req.ticket,input)),
          Promise.resolve().then(()=>store.createAndReserve(a,req.ticket,input)),
          Promise.resolve().then(()=>store.createAndReserve(a,other.ticket,'separate request'))
        ]);
        assert.equal(results.filter(x=>x.status==='fulfilled'&&x.value.reserved).length,1);
        assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.code==='CONVERSATION_TICKET_USED').length,1);
        assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.code==='CONVERSATION_CREATE_STALE').length,1);
        const r=results.find(x=>x.status==='fulfilled'&&x.value.reserved).value;
        let tempObserved=false;const original=fs.renameSync;
        try{
          if(engine==='json')fs.renameSync=function(from,to){
            if(to===jsonPath(root,a)){
              const bytes=fs.readFileSync(from);
              assert.ok(bytes.includes(input)&&bytes.includes(answer));
              assert.equal(path.dirname(from),rootPath(root));
              assert.equal(fs.statSync(from).mode&0o777,0o600);
              tempObserved=true;
            }
            return original.call(this,from,to);
          };
          store.commitTurn(a,completion(r,answer));
        }finally{fs.renameSync=original;}
        if(engine==='json')assert.equal(tempObserved,true);
        else{
          const file=sqlitePath(root);
          const wal=fs.readFileSync(file+'-wal');
          assert.ok(wal.includes(input)&&wal.includes(answer));
          assert.equal(fs.statSync(file+'-wal').mode&0o777,0o600);
          assert.equal(fs.statSync(file+'-shm').mode&0o777,0o600);
          assert.ok(!fs.readFileSync(file+'-shm').includes(input));
          const db=new DatabaseSync(file);
          try {
            assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
            assert.equal(fs.statSync(file+'-wal').size,0);
          }finally{db.close();}
        }
        assert.equal(store.readOwn(b,req.conversationId),null);
        assert.equal(store.readOwn(a,req.conversationId).turns.length,1);
        assertNoCanary(assert,root,[input,answer],[rootPath(root)]);
        store.close();
        assert.ok(fs.readdirSync(rootPath(root)).every(n=>!n.includes('.tmp.')));
        if(engine==='sqlite'){
          const file=sqlitePath(root);
          for(const suffix of ['-wal','-shm'])if(fs.existsSync(file+suffix)){
            const bytes=fs.readFileSync(file+suffix);
            assert.ok(!bytes.includes(input)&&!bytes.includes(answer));
          }
        }
        assertNoCanary(assert,root,[input,answer],[rootPath(root)]);
        const log=path.resolve(__dirname,'../../../orient.log');
        if(fs.existsSync(log)){
          const bytes=fs.readFileSync(log);
          assert.ok(!bytes.includes(input)&&!bytes.includes(answer));
        }
      }finally{if(store)store.close();lock.release();fs.rmSync(root,{recursive:true,force:true});}
    });
}
