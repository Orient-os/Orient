'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ensurePrivateStorageDirectory = require('../../filesystem/private-storage-directory');
const { verifyRuntimeMaintenanceLock } = require('../../backup/maintenance-lock');
const { inspectRestorePlatform } = require('../../backup/restore-platform-guard');
const {
  fail,isContractError,invariant,ownScope,empty,decode,assertRecord,serialize,
  reserve,transition,recover,validId,validateReserve,validateCompletion
} = require('../../../core/conversations/conversation-aggregate');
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
// to arbitrary user data. No app.js composition, HTTP endpoint, model or
// permission is wired in this slice.
function openConversationStore({engine,repoRoot,maintenanceLock}={}) {
  let root,adapter,registered=false;
  try {
    const strategy=linuxLockStrategy(repoRoot,maintenanceLock);
    invariant(engine==='json'||engine==='sqlite');
    const agentIdentity=privateDirectory(strategy.agentDirectory);
    root=path.join(strategy.agentDirectory,'conversations-v1');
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
      :new (require('./sqlite-adapter'))(root,verify);
    const activeAttempts=new Set();
    let closed=false,poisoned=false;
    const poisonScopes=new Set();
    const key=scope=>JSON.stringify([scope.tenantId,scope.userId]);
    function transact(scope,operation,{create=false}={}) {
      if(closed||poisoned||poisonScopes.has(key(scope))) fail('CONVERSATION_STORAGE_UNAVAILABLE');
      try {
        return adapter.transact(scope,(raw,storedRevision)=>{
          const record=raw===null?(create?empty(scope):null):decode(raw,scope);
          if(storedRevision!==null)invariant(record!==null&&record.revision===storedRevision);
          const decision=operation(record);
          if(!decision.changed)return {result:decision.result};
          assertRecord(record,scope);
          return {result:decision.result,raw:serialize(record),revision:record.revision};
        });
      } catch(error) {
        if(isContractError(error)&&error.code!=='CONVERSATION_STORAGE_UNAVAILABLE')throw error;
        // A failed/ambiguous write is never retried against cached state.
        // SQLite shares its connection between accounts; stop that connection.
        if(engine==='sqlite')poisoned=true;
        else poisonScopes.add(key(scope));
        fail('CONVERSATION_STORAGE_UNAVAILABLE');
      }
    }
    function recoverScope(scope) {
      // Resolve abandoned PENDING before exposing or admitting any new work.
      // This is its own durable transaction so a subsequent invalid command
      // cannot roll recovery back. In-process active reservations stay pending.
      transact(scope,record=>record?recover(record,activeAttempts):{changed:false});
    }
    function finish(principal,req,state) {
      const scope=ownScope(principal);
      validateCompletion(req,state);
      recoverScope(scope);
      const result=transact(scope,record=>{
        if(record===null)fail('CONVERSATION_NOT_FOUND');
        return transition(record,req,state);
      });
      activeAttempts.delete(result.attemptId);
      return result;
    }
    return Object.freeze({
      reserveTurn(principal,req) {
        const scope=ownScope(principal);
        validateReserve(req);
        recoverScope(scope);
        const result=transact(scope,record=>reserve(record,req),{create:true});
        if(result.reserved)activeAttempts.add(result.attemptId);
        return result;
      },
      commitTurn(principal,req){return finish(principal,req,'COMPLETED');},
      failTurn(principal,req){return finish(principal,req,'FAILED');},
      cancelTurn(principal,req){return finish(principal,req,'CANCELLED');},
      readOwn(principal,conversationId) {
        const scope=ownScope(principal);
        if(conversationId!==undefined&&!validId(conversationId))fail('CONVERSATION_REQUEST_INVALID');
        recoverScope(scope);
        return transact(scope,record=>({changed:false,result:conversationId===undefined?record:
          record?.conversations.find(c=>c.id===conversationId)??null}));
      },
      close() {
        if(closed)return;
        try {
          adapter.close();
          closed=true;activeAttempts.clear();poisonScopes.clear();
          openRoots.delete(root);
        } catch {poisoned=true;fail('CONVERSATION_STORAGE_UNAVAILABLE');}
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
