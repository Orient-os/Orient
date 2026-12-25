'use strict';

const {assertPersistencePrincipal}=require('../security/persistence-principal');
const {INPUT_LIMIT,ANSWER_LIMIT}=require('../conversations/conversation-aggregate');
const {parseDisposition,staticReply,CLASSIFIER_SYSTEM,ANSWER_SYSTEM}=require('./classifier-contract');
const {assertLocalTextGuard}=require('./local-text-guard');
const {isChatLeaseCurrent}=require('./user-chat-lifecycle');
const CLASSIFY_MS=10000, ANSWER_MS=45000, TOTAL_MS=60000, COMMIT_MS=5000;
const codeError=code=>Object.assign(new Error(code),{code});
const result=(code,extra={})=>Object.freeze({code,...extra});
const restartRequired=extra=>result('ANSWER_RESTART_REQUIRED',{...extra,restartRequired:true,
  message:'الجلسة تحتاج إعادة تشغيل قبل محاولة جديدة.'});
function scope(principal) {
  const p=assertPersistencePrincipal(principal);
  if(p.role!=='user'||!p.tenantId.isWellFormed()||!p.userId.isWellFormed())throw codeError('ANSWER_UNAVAILABLE');
  return JSON.stringify([p.tenantId,p.userId]);
}
function validRequest(req){
  return req&&typeof req==='object'&&Object.keys(req).length===3&&
    Object.hasOwn(req,'kind')&&Object.hasOwn(req,'ticket')&&Object.hasOwn(req,'input')&&
    ['create','append'].includes(req.kind)&&typeof req.ticket==='string'&&req.ticket.length<=1024&&
    typeof req.input==='string'&&req.input.isWellFormed()&&req.input.trim()&&req.input.length<=INPUT_LIMIT;
}
function terminalKey(r){
  return {conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration};
}
function publicKey(r){
  return {conversationId:r.conversationId,requestId:r.requestId,turnId:r.turnId};
}
function history(store,p,r,input) {
  const c=store.readOwn(p,r.conversationId);
  if(!c||!Array.isArray(c.turns)||c.turns.at(-1)?.id!==r.turnId||c.turns.at(-1)?.state!=='PENDING')throw codeError('ANSWER_UNAVAILABLE');
  const messages=[];
  for(const turn of c.turns){
    if(turn.state==='COMPLETED'){
      if(messages.length>=254)throw codeError('ANSWER_UNAVAILABLE');
      messages.push({role:'user',content:turn.input},{role:'assistant',content:turn.answer});
    }
  }
  messages.push({role:'user',content:input});
  return messages;
}
// Instantiate exactly once per future Runtime; this slice wires no consumer.
// Slots are keyed by issued tenant/user identity, not cookie or request data.
function createAnswerOnlyCoordinator({store,guard}={}) {
  assertLocalTextGuard(guard);
  for(const method of ['issueCreate','issueAppend','createAndReserve','appendAndReserve','readOwn','commitTurn','failTurn','cancelTurn','lookupOwnRequest'])
    if(typeof store?.[method]!=='function')throw codeError('ANSWER_UNAVAILABLE');
  const slots=new Map();let stopping=false;
  const release=(key,slot)=>{
    if(slot.finished&&slot.outstanding===0&&!slot.uncertain&&slots.get(key)===slot)slots.delete(key);
  };
  const stalled=slot=>!!slot&&(slot.uncertain||slot.finished&&slot.outstanding>0);
  function stop(slot,code){
    if(!slot.controller.signal.aborted){slot.reason=code;slot.controller.abort();}
  }
  function check(slot,deadline){
    if(slot.chatLease&&!isChatLeaseCurrent(slot.chatLease,slot.principal))stop(slot,'ANSWER_CANCELLED');
    if(performance.now()>=deadline)stop(slot,'ANSWER_TIMEOUT');
    if(slot.controller.signal.aborted)throw codeError(slot.reason||'ANSWER_FAILED');
  }
  async function phase(key,slot,deadline,op){
    check(slot,deadline);
    const signal=slot.controller.signal;
    let timer,onAbort;
    const interrupted=new Promise((_,reject)=>{
      onAbort=()=>reject(codeError(slot.reason||'ANSWER_FAILED'));
      signal.addEventListener('abort',onAbort,{once:true});
      timer=setTimeout(()=>stop(slot,'ANSWER_TIMEOUT'),Math.max(0,deadline-performance.now()));
      if(signal.aborted)onAbort();
    });
    slot.outstanding++;
    const operation=Promise.resolve().then(()=>{check(slot,deadline);return op(signal);});
    const observed=operation.then(
      value=>{slot.outstanding--;release(key,slot);return value;},
      e=>{if(e?.code==='ANSWER_PROVIDER_STOP_UNKNOWN')slot.uncertain=true;
        slot.outstanding--;release(key,slot);throw e;}
    );
    try {
      const value=await Promise.race([observed,interrupted]);
      check(slot,deadline);return value;
    }finally{clearTimeout(timer);signal.removeEventListener('abort',onAbort);}
  }
  async function submit(principal,req,callerSignal,chatLease=null) {
    let key;
    try{key=scope(principal);}catch{return result('ANSWER_UNAVAILABLE');}
    if(stopping||!validRequest(req)||(callerSignal!==undefined&&!(callerSignal instanceof AbortSignal)))return result('ANSWER_UNAVAILABLE');
    if(callerSignal?.aborted||(chatLease!==null&&!isChatLeaseCurrent(chatLease,principal)))return result('ANSWER_CANCELLED',{state:'CANCELLED'});
    if(stalled(slots.get(key)))return restartRequired({});
    if(slots.has(key)||slots.size>=2)return result('ANSWER_BUSY',{retryAfterSeconds:1,restartRequired:[...slots.values()].some(stalled)});
    // Snapshot before awaiting; never retain untrusted request object.
    const {kind,ticket,input}=req;
    const start=performance.now(), classifyDeadline=start+CLASSIFY_MS,
      answerDeadline=start+CLASSIFY_MS+ANSWER_MS,totalDeadline=start+TOTAL_MS;
    const slot={controller:new AbortController(),reason:null,outstanding:0,finished:false,uncertain:false,principal,chatLease};
    slots.set(key,slot);
    const fromCaller=()=>stop(slot,'ANSWER_CANCELLED');
    const fromStore=()=>stop(slot,'ANSWER_CANCELLED');
    callerSignal?.addEventListener('abort',fromCaller,{once:true});
    chatLease?.signal.addEventListener('abort',fromCaller,{once:true});
    if(callerSignal?.aborted||chatLease?.signal.aborted)fromCaller();
    let r,commitStarted=false;
    try {
      await phase(key,slot,classifyDeadline,signal=>guard.verify(signal,chatLease));
      check(slot,classifyDeadline);
      r=kind==='create'?store.createAndReserve(principal,ticket,input,slot.controller.signal,chatLease):
        store.appendAndReserve(principal,ticket,input,slot.controller.signal,chatLease);
      if(r.reserved!==true||r.state!=='PENDING'||!(r.signal instanceof AbortSignal))throw codeError('ANSWER_UNAVAILABLE');
      r.signal.addEventListener('abort',fromStore,{once:true});if(r.signal.aborted)fromStore();
      check(slot,classifyDeadline);
      const messages=history(store,principal,r,input);
      const classification=await phase(key,slot,classifyDeadline,signal=>guard.complete('classify',[{role:'system',content:CLASSIFIER_SYSTEM},...messages],signal,chatLease));
      const disposition=parseDisposition(classification);
      const answer=disposition==='ANSWER_ONLY'?
        await phase(key,slot,Math.min(answerDeadline,performance.now()+ANSWER_MS),signal=>guard.complete('answer',[{role:'system',content:ANSWER_SYSTEM},...messages],signal,chatLease)):
        staticReply(disposition,input);
      if(typeof answer!=='string'||!answer.trim()||!answer.isWellFormed()||answer.length>ANSWER_LIMIT)throw codeError('ANSWER_FAILED');
      const commitDeadline=Math.min(totalDeadline,performance.now()+COMMIT_MS);
      check(slot,commitDeadline);
      commitStarted=true;
      const saved=store.commitTurn(principal,{...terminalKey(r),answer});
      if(saved.state!=='COMPLETED'||saved.turnId!==r.turnId||saved.requestId!==r.requestId)throw codeError('ANSWER_FAILED');
      // A synchronous commit cannot be interrupted. A late durable receipt
      // is deliberately not reported as failure or retried; lookup resolves it.
      if(performance.now()>=commitDeadline||slot.controller.signal.aborted||(chatLease&&!isChatLeaseCurrent(chatLease,principal)))
        return result('ANSWER_RECEIPT_UNKNOWN',{state:'INDETERMINATE',...publicKey(r)});
      return result('ANSWER_COMPLETED',{state:'COMPLETED',...publicKey(r),answer});
    }catch(e){
      if(chatLease&&!isChatLeaseCurrent(chatLease,principal))stop(slot,'ANSWER_CANCELLED');
      const raw=slot.reason||e?.code;
      const code=raw==='ANSWER_CANCELLED'?'ANSWER_CANCELLED':raw==='ANSWER_TIMEOUT'?'ANSWER_TIMEOUT':
        raw==='ANSWER_FAILED'||raw==='ANSWER_PROVIDER_STOP_UNKNOWN'?'ANSWER_FAILED':'ANSWER_UNAVAILABLE';
      if(!r)return result(code);
      // Only a known pre-mutation store fence rejection can be cancelled.
      // Everything else after commit entry remains lookup-only, not retried.
      if(commitStarted&&!(e?.code==='CONVERSATION_SCOPE_DISABLED'&&slot.controller.signal.aborted))
        return result('ANSWER_RECEIPT_UNKNOWN',{state:'INDETERMINATE',...publicKey(r)});
      if(raw==='CONVERSATION_RECOVERY_REQUIRED')return result('ANSWER_UNAVAILABLE',{state:'INDETERMINATE',...publicKey(r)});
      try{
        const saved=code==='ANSWER_CANCELLED'?store.cancelTurn(principal,terminalKey(r)):
          store.failTurn(principal,{...terminalKey(r),failureCode:code});
        const fields={state:saved.state,...publicKey(r)};
        return slot.uncertain?restartRequired(fields):result(code,fields);
      }catch{
        // Delete/disable, poisoned storage and an uncertain commit are never
        // silently repaired or retried; no answer leaves this path.
        const fields={state:'INDETERMINATE',...publicKey(r)};
        return slot.uncertain?restartRequired(fields):result('ANSWER_RECEIPT_UNKNOWN',fields);
      }
    }finally{
      r?.signal?.removeEventListener('abort',fromStore);
      callerSignal?.removeEventListener('abort',fromCaller);chatLease?.signal.removeEventListener('abort',fromCaller);slot.finished=true;release(key,slot);
    }
  }
  return Object.freeze({
    issueCreate(p){scope(p);if(stopping)throw codeError('ANSWER_UNAVAILABLE');return store.issueCreate(p);},
    issueAppend(p,id){scope(p);if(stopping)throw codeError('ANSWER_UNAVAILABLE');return store.issueAppend(p,id);},
    submit,
    lookup(p,id,requestId){scope(p);return store.lookupOwnRequest(p,id,requestId);},
    status(p){const slot=slots.get(scope(p)),ownStalled=!!slot&&stalled(slot);return Object.freeze({active:!!slot,stalled:ownStalled,restartRequired:ownStalled||slots.size>=2&&[...slots.values()].some(stalled)});},
    shutdown(){stopping=true;for(const slot of slots.values())stop(slot,'ANSWER_CANCELLED');return Object.freeze({activeSlots:slots.size,restartRequired:[...slots.values()].some(s=>s.uncertain||s.outstanding>0)});}
  });
}
module.exports={createAnswerOnlyCoordinator};
