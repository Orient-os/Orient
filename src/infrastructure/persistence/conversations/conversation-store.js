'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ensurePrivateStorageDirectory = require('../../filesystem/private-storage-directory');
const { verifyRuntimeMaintenanceLock } = require('../../backup/maintenance-lock');
const { inspectRestorePlatform } = require('../../backup/restore-platform-guard');
const {
  fail,isContractError,invariant,ownScope,empty,decode,assertRecord,serialize,
  reserve,transition,recover,validId,validateReserve,validateCompletion,assertActive,deleteHistory,disableScope,setQuota
} = require('../../../core/conversations/conversation-aggregate');
const { createTicketRegistry } = require('../../../core/conversations/conversation-tickets');
const { JsonConversationAdapter, boundedRead, atomicWrite, syncDirectory, same } = require('./private-json');

// A private lifetime strategy, not a caller-provided assertion or timed lease.
// Only one instance in the runtime may use the protected directory. Changing
// adapter on the same history requires a separate migration contract.
const openRoots = new Set();
function linuxLockStrategy(repoRoot,maintenanceLock) {
  if (process.platform !== 'linux' || !inspectRestorePlatform().supported) fail('CONVERSATION_PLATFORM_UNSUPPORTED');
  invariant(typeof repoRoot === 'string' && path.isAbsolute(repoRoot) && path.resolve(repoRoot) === repoRoot &&
    fs.realpathSync(repoRoot) === repoRoot);
  const verify = () => invariant(verifyRuntimeMaintenanceLock(maintenanceLock,repoRoot));
  verify();
  const agentDirectory=path.join(repoRoot,'data','agent');
  invariant(fs.realpathSync(agentDirectory)===agentDirectory);
  return Object.freeze({ verify, agentDirectory });
}
function privateDirectory(directory) {
  const stat=fs.lstatSync(directory,{bigint:true});
  invariant(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid===BigInt(process.getuid()) &&
    (stat.mode&0o7777n)===0o700n && fs.realpathSync(directory)===directory);
  return stat;
}

// The caller supplies the already-acquired runtime capability, not a path
// to arbitrary user data. The internal v3 HTTP composition uses this one
// handle; opening it never grants model, network or owner authority.
function openConversationStore({engine,repoRoot,maintenanceLock,schemaVersion=2}={}) {
  let root,adapter,registered=false;
  try {
    const strategy=linuxLockStrategy(repoRoot,maintenanceLock);
    invariant(engine==='json'||engine==='sqlite');
    invariant(schemaVersion===2||schemaVersion===3);
    const agentIdentity=privateDirectory(strategy.agentDirectory);
    // Refuse incompatible roots in either direction, even an engine marker.
    // A deployment or downgrade must never silently hide existing history.
    for(const version of [1,2,3].filter(v=>v!==schemaVersion)){
      try { fs.lstatSync(path.join(strategy.agentDirectory,'conversations-v'+version)); fail('CONVERSATION_SCHEMA_UNSUPPORTED'); }
      catch(error){if(error.code!=='ENOENT')throw error;}
    }
    root=path.join(strategy.agentDirectory,'conversations-v'+schemaVersion);
    invariant(!openRoots.has(root));
    invariant(ensurePrivateStorageDirectory(root,{mode:0o700,repairPermissions:false,create:true})===root);
    syncDirectory(strategy.agentDirectory);
    const rootIdentity=privateDirectory(root);
    const verifyRoot=()=>{
      strategy.verify();
      invariant(same(agentIdentity,privateDirectory(strategy.agentDirectory)) &&
        same(rootIdentity,privateDirectory(root)));
    };
    // Bind the logical history to its adapter. An unsupported or missing
    // marker next to existing data must never look like a fresh account.
    verifyRoot();
    const marker=path.join(root,'engine');
    const raw=engine+'\n';
    let markerState=boundedRead(marker,32);
    if(!markerState) {
      invariant(fs.readdirSync(root).length===0);
      atomicWrite(marker,raw,null,verifyRoot);
      markerState=boundedRead(marker,32,true);
    }
    invariant(markerState.raw===raw);
    const verify=()=>{
      verifyRoot();
      const current=boundedRead(marker,32,true);
      invariant(same(markerState.stat,current.stat)&&current.raw===raw);
    };
    openRoots.add(root);registered=true;
    adapter=engine==='json'?new JsonConversationAdapter(root,verify)
      :new (require('./sqlite-adapter'))(root,verify,schemaVersion);
    let personalFiles;
    const activeAttempts=new Map(), barriers=new Set(), tickets=createTicketRegistry();
    let closed=false,closing=false,poisoned=false;
    const poisonScopes=new Set();
    const key=scope=>JSON.stringify([scope.tenantId,scope.userId]);
    function ensureUsable(scope) {
      if(closed||closing||poisoned||poisonScopes.has(key(scope)))fail('CONVERSATION_STORAGE_UNAVAILABLE');
    }
    function protect(scope,operation) {
      ensureUsable(scope);
      try{return operation();}
      catch(error){
        if(isContractError(error)&&error.code!=='CONVERSATION_STORAGE_UNAVAILABLE')throw error;
        if(engine==='sqlite')poisoned=true;else poisonScopes.add(key(scope));
        fail('CONVERSATION_STORAGE_UNAVAILABLE');
      }
    }
    function transact(scope,operation,{create=false}={}) {
      return protect(scope,()=>adapter.transact(scope,(raw,storedRevision)=>{
        const record=raw===null?(create?empty(scope,schemaVersion):null):decode(raw,scope,schemaVersion);
        if(storedRevision!==null)invariant(record!==null&&record.revision===storedRevision);
        const decision=operation(record);
        if(!decision.changed)return {result:decision.result};
        assertRecord(record,scope,schemaVersion);
        return {result:decision.result,raw:serialize(record),revision:record.revision};
      }));
    }
    function readRecord(scope) {
      return protect(scope,()=>{
        const {raw,revision}=adapter.read(scope);
        const record=raw===null?null:decode(raw,scope,schemaVersion);
        if(revision!==null)invariant(record!==null&&record.revision===revision);
        return record;
      });
    }
    function checkBarrier(scope){if(barriers.has(key(scope)))fail('CONVERSATION_SCOPE_DISABLED');}
    function activeFor(record) {
      const ids=new Set();
      for(const c of record?.conversations??[])for(const t of c.turns){
        const active=activeAttempts.get(t.attemptId);
        if(active?.scope===key(record)&&active.conversationId===c.id)ids.add(t.attemptId);
      }
      return ids;
    }
    function ready(record) {
      assertActive(record);
      const active=activeFor(record);
      if(record?.conversations.some(c=>c.turns.some(t=>t.state==='PENDING'&&!active.has(t.attemptId))))
        fail('CONVERSATION_RECOVERY_REQUIRED');
    }
    function readReady(scope) {checkBarrier(scope);const record=readRecord(scope);ready(record);return record;}
    function issue(principal,kind,id) {
      const scope=ownScope(principal),record=readReady(scope)??empty(scope,schemaVersion);
      const c=kind==='append'?record.conversations.find(c=>c.id===id):undefined;
      if(kind==='append'&&!c)fail('CONVERSATION_NOT_FOUND');
      return tickets.issue(principal,kind,record,c);
    }
    // A guarded attempt carries the coordinator's process-local cancellation
    // signal. Authority is checked inside the store's synchronous transaction,
    // not only in the caller. No asynchronous callback can run between the
    // final check and the adapter mutation/commit. Legacy direct callers lack
    // an inference fence; they cannot finish a guarded attempt as unguarded.
    function checkFence(signal){
      if(signal!==null&&(!(signal instanceof AbortSignal)||signal.aborted))fail('CONVERSATION_SCOPE_DISABLED');
    }
    function checkChatLease(lease,principal){
      if(lease!==null&&!require('../../../core/answer-only/user-chat-lifecycle').isChatLeaseCurrent(lease,principal))
        fail('CONVERSATION_SCOPE_DISABLED');
    }
    function admit(principal,ticket,input,kind,terminal=null,fenceSignal=null,chatLease=null){
      if(terminal&&schemaVersion!==3)fail('CONVERSATION_SCHEMA_UNSUPPORTED');
      if(kind!=='create'&&kind!=='append')fail('CONVERSATION_REQUEST_INVALID');
      const scope=ownScope(principal);checkBarrier(scope);ensureUsable(scope);
      const t=tickets.verify(principal,ticket,kind);
      const req={conversationId:t.conversationId,requestId:t.requestId,generation:t.generation,
        conversationGeneration:t.conversationGeneration,input};
      validateReserve(req);
      const result=transact(scope,record=>{
        if(!record)fail('CONVERSATION_NOT_FOUND');
        ready(record);
        checkFence(fenceSignal);checkChatLease(chatLease,principal);
        const reserved=reserve(record,req,kind,t.createEpoch);
        if(!terminal)return reserved;
        // Neither a PENDING payload nor an active/model slot ever escapes
        // this transaction. Only its terminal record is serialized.
        const r=reserved.result;
        const {state,...fields}=terminal;
        checkChatLease(chatLease,principal);
        const committed=transition(record,{conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,
          generation:r.generation,conversationGeneration:r.conversationGeneration,...fields},state);
        return state==='COMPLETED'?{...committed,result:{...committed.result,answer:fields.answer}}:committed;
      },{create:kind==='create'});
      if(terminal)return Object.freeze(result);
      const controller=new AbortController();
      activeAttempts.set(result.attemptId,{scope:key(scope),conversationId:result.conversationId,controller,
        fenceSignal,chatLease,sessionId:principal.sessionId});
      return Object.freeze({...result,signal:controller.signal});
    }
    function finish(principal,req,state) {
      const scope=ownScope(principal);checkBarrier(scope);
      validateCompletion(req,state,schemaVersion);
      const result=transact(scope,record=>{
        if(record===null)fail('CONVERSATION_NOT_FOUND');
        ready(record);
        const active=activeAttempts.get(req.attemptId);
        if(active&&(active.fenceSignal!==null||active.chatLease!==null)){
          if(active.scope!==key(scope)||active.conversationId!==req.conversationId||active.sessionId!==principal.sessionId)
            fail('CONVERSATION_TURN_CONFLICT');
          if(state==='COMPLETED'){checkFence(active.fenceSignal);checkChatLease(active.chatLease,principal);}
        }
        return transition(record,req,state);
      });
      const active=activeAttempts.get(result.attemptId);
      activeAttempts.delete(result.attemptId);
      if(state==='CANCELLED')active?.controller.abort();
      return Object.freeze(result);
    }
    function publicTurn(t) {return {id:t.id,createdAt:t.createdAt,endedAt:t.endedAt,state:t.state,input:t.input,answer:t.answer,failureCode:t.failureCode,...(schemaVersion===3?{source:t.source}:{})};}
    function publicConversation(c) {return {id:c.id,createdAt:c.createdAt,updatedAt:c.updatedAt,turns:c.turns.map(publicTurn)};}
    function lifecycle(principal,action,id) {
      const scope=ownScope(principal);checkBarrier(scope);
      const before=readRecord(scope)??empty(scope,schemaVersion);
      if(action==='delete'||action==='clear'){
        assertActive(before);
        if(id!==undefined&&!before.conversations.some(c=>c.id===id))fail('CONVERSATION_NOT_FOUND');
      }
      const k=key(scope),selected=[...activeAttempts].filter(([,a])=>a.scope===k&&(id===undefined||a.conversationId===id));
      barriers.add(k);
      // Stop future admission and late completion even in a synchronous abort listener.
      // No await between fence acquisition and durable mutation.
      try{
        for(const [,a] of selected)a.controller.abort();
        return transact(scope,record=>action==='delete'||action==='clear'?deleteHistory(record,id):disableScope(record,action==='remove'),{create:true});
      }finally{
        for(const [attempt] of selected)activeAttempts.delete(attempt);
        barriers.delete(k);
      }
    }
    return Object.freeze({
      issueCreate(principal){return issue(principal,'create');},
      issueAppend(principal,id){if(!validId(id))fail('CONVERSATION_REQUEST_INVALID');return issue(principal,'append',id);},
      createAndReserve(principal,ticket,input,fenceSignal=null,chatLease=null){return admit(principal,ticket,input,'create',null,fenceSignal,chatLease);},
      appendAndReserve(principal,ticket,input,fenceSignal=null,chatLease=null){return admit(principal,ticket,input,'append',null,fenceSignal,chatLease);},
      ...(schemaVersion===3?{
        workspace(principal,body){
          const scope=ownScope(principal);
          readReady(scope);
          personalFiles??=require('./personal-files').createPersonalFiles(strategy.agentDirectory,verify);
          return personalFiles(principal,body);
        },
        recordLocalNotReady(principal,kind,ticket,input,chatLease=null){
          return admit(principal,ticket,input,kind,{state:'FAILED',failureCode:'LOCAL_MODEL_NOT_READY'},null,chatLease);
        },
        recordLocalStaticReply(principal,kind,ticket,input,disposition,chatLease=null){
          // Accept only the closed deterministic contract, never arbitrary
          // answer strings supplied under the name of a static reply.
          const {classifyText,validateDisposition,staticReply}=require('../../../core/answer-only/classifier-contract');
          if(!['ACTION','UNSUPPORTED_ACTION','CLARIFY'].includes(disposition)||validateDisposition(classifyText(input))!==disposition)
            fail('CONVERSATION_REQUEST_INVALID');
          return admit(principal,ticket,input,kind,{state:'COMPLETED',answer:staticReply(disposition,input)},null,chatLease);
        },
        cancelTicket(principal,kind,ticket){
          const scope=ownScope(principal);checkBarrier(scope);ensureUsable(scope);
          if(kind!=='create'&&kind!=='append')fail('CONVERSATION_REQUEST_INVALID');
          // There is no live inference in this slice. Cancel only the exact
          // as-yet-unused session-bound ticket; never mutate terminal turns.
          const t=tickets.verify(principal,ticket,kind);
          return Object.freeze({cancelled:true,conversationId:t.conversationId,requestId:t.requestId});
        }
      }:{}),
      commitTurn(principal,req){return finish(principal,req,'COMPLETED');},
      failTurn(principal,req){return finish(principal,req,'FAILED');},
      cancelTurn(principal,req){return finish(principal,req,'CANCELLED');},
      reconcileOwn(principal) {
        const scope=ownScope(principal);checkBarrier(scope);
        return transact(scope,record=>{
          if(!record)return {changed:false,result:Object.freeze({reconciled:false})};
          assertActive(record);
          const decision=recover(record,activeFor(record));
          return {...decision,result:Object.freeze({reconciled:decision.changed})};
        });
      },
      readOwn(principal,id) {
        const scope=ownScope(principal);
        if(!validId(id))fail('CONVERSATION_REQUEST_INVALID');
        const c=readReady(scope)?.conversations.find(c=>c.id===id);
        return c?publicConversation(c):null;
      },
      lookupOwnRequest(principal,id,requestId){
        const scope=ownScope(principal);
        if(!validId(id)||!validId(requestId))fail('CONVERSATION_REQUEST_INVALID');
        const t=readReady(scope)?.conversations.find(c=>c.id===id)?.turns.find(t=>t.requestId===requestId);
        return Object.freeze(t?{state:t.state,conversationId:id,turnId:t.id,reserved:false,...(schemaVersion===3?{source:t.source,failureCode:t.failureCode,...(t.state==='COMPLETED'?{answer:t.answer}:{})}:{})}:{state:'UNKNOWN',reserved:false});
      },
      listOwn(principal,options={}){
        const scope=ownScope(principal);
        if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>k!=='limit'&&k!=='cursor'))fail('CONVERSATION_REQUEST_INVALID');
        const {limit=50,cursor=null}=options,record=readReady(scope)??empty(scope,schemaVersion);
        if(!Number.isInteger(limit)||limit<1||limit>100)fail('CONVERSATION_REQUEST_INVALID');
        const offset=cursor===null?0:tickets.parseCursor(principal,cursor,record.revision);
        const conversations=record.conversations.slice(offset,offset+limit).map(c=>({id:c.id,createdAt:c.createdAt,updatedAt:c.updatedAt,turnCount:c.turns.length}));
        const next=offset+conversations.length;
        return {conversations,nextCursor:next<record.conversations.length?tickets.cursor(principal,record.revision,next):null};
      },
      exportOwn(principal){
        const scope=ownScope(principal),record=readReady(scope);
        return {schemaVersion,exportedAt:new Date().toISOString(),conversations:record?.conversations.map(publicConversation)??[]};
      },
      setQuotaOwn(principal,n){
        const scope=ownScope(principal);checkBarrier(scope);
        return transact(scope,record=>{ready(record);return setQuota(record,n);},{create:true});
      },
      deleteOwnConversation(principal,id){if(!validId(id))fail('CONVERSATION_REQUEST_INVALID');return lifecycle(principal,'delete',id);},
      deleteOwnHistory(principal){return lifecycle(principal,'clear');},
      disableOwnConversationScope(principal){return lifecycle(principal,'disable');},
      deleteOwnConversationScope(principal){return lifecycle(principal,'remove');},
      close() {
        if(closed||closing)return;
        closing=true;
        try {
          for(const a of activeAttempts.values())a.controller.abort();
          adapter.close();
          closed=true;activeAttempts.clear();poisonScopes.clear();tickets.close();
          openRoots.delete(root);
        } catch {poisoned=true;fail('CONVERSATION_STORAGE_UNAVAILABLE');}
        finally{closing=false;}
      }
    });
  } catch(error) {
    // If initialization did not establish a store, there is no handle to return.
    // Do not remove durable data or sidecars when opening fails.
    if(adapter){try{adapter.close();}catch{registered=false;}}
    if(registered&&!error?.conversationCloseFailed&&!error?.closeError&&!error?.cause)openRoots.delete(root);
    if(isContractError(error))throw error;
    fail('CONVERSATION_STORAGE_UNAVAILABLE');
  }
}
module.exports = { openConversationStore };
