'use strict';

const {assertPersistencePrincipal}=require('../../security/persistence-principal');
const catalog=require('../../model/provider-catalog');
const {createRateAdmission}=require('./rate-admission');
const {types}=require('node:util');
const {createHash}=require('node:crypto');
const {project,sameProjection,field}=require('./projection');
const {ANSWER_LIMIT}=require('../../conversations/conversation-aggregate');

const MAX_ENTRIES=256,MAX_LEASES=256,MAX_SCOPE_LEASES=2,MAX_TOMBSTONES=256,LEASE_MS=60000;
const CONTEXTS=new Set(['CURRENT_ONLY','COMPLETED_HISTORY']);
const result=(code,extra={})=>Object.freeze({code,...extra});
const unavailable=()=>result('BYOK_UNAVAILABLE');
function identity(principal){
  const p=assertPersistencePrincipal(principal);
  if(p.role!=='user'||!p.tenantId.isWellFormed()||!p.userId.isWellFormed()||!p.sessionId.isWellFormed())
    throw new Error('BYOK_UNAVAILABLE');
  return {
    user:JSON.stringify([p.tenantId,p.userId]),
    session:JSON.stringify([p.tenantId,p.userId,p.sessionId]),
    key:providerId=>JSON.stringify([p.tenantId,p.userId,p.sessionId,providerId])
  };
}
function provider(id){
  return typeof id==='string'?catalog.get(id):null;
}
function binding(selection){
  try{
    if(!selection||typeof selection!=='object'||types.isProxy(selection)||
       ![Object.prototype,null].includes(Object.getPrototypeOf(selection)))return null;
    const fields=['providerId','model','origin','contextScope'];
    const descriptors=Object.getOwnPropertyDescriptors(selection);
    if(Reflect.ownKeys(descriptors).length!==fields.length||
       !fields.every(k=>Object.hasOwn(descriptors,k)&&descriptors[k].enumerable===true&&Object.hasOwn(descriptors[k],'value')))return null;
    // Read own data descriptors only. Never invoke caller accessors.
    const [providerId,model,origin,contextScope]=fields.map(k=>descriptors[k].value),c=provider(providerId);
    // The only approved catalog entries in this slice have explicit default
    // model identifiers. Do not silently supply a default for omitted input.
    if(!c||typeof model!=='string'||model!==c.defaultModel||origin!==new URL(c.endpoint).origin||
       !CONTEXTS.has(contextScope))return null;
    return Object.freeze({providerId,model,origin,endpoint:c.endpoint,contextScope});
  }catch{return null;}
}
function sameBinding(a,b){
  return !!a&&!!b&&a.providerId===b.providerId&&a.model===b.model&&a.origin===b.origin&&a.endpoint===b.endpoint&&a.contextScope===b.contextScope;
}
function validKey(value){
  return typeof value==='string'&&value.length>=16&&value.length<=512&&!/[^A-Za-z0-9._~+\/=-]/.test(value);
}
// Internal only. No default wire, real network import, public secret
// getter, or production consumer. Construction dependencies are trusted:
// readOwn must enforce scope; wire must initiate synchronously and consume
// its temporary authorization bytes before returning. HTTP is a later gate.
function createByokSessionGrants({now=()=>performance.now(),store,wire,timeoutMs=30000}={}){
  if(typeof now!=='function')throw new TypeError('BYOK_CLOCK_REQUIRED');
  const transportEnabled=store!==undefined||wire!==undefined;
  if(transportEnabled&&(!store||typeof store.readOwn!=='function'||typeof wire!=='function'||
     !Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000))
    throw new TypeError('BYOK_TRANSPORT_REQUIRED');
  const readOwn=transportEnabled?store.readOwn.bind(store):null;
  const rate=createRateAdmission({now}),entries=new Map(),leases=new Map(),previews=new Map(),active=new Set(),
    blockedUsers=new Set(),blockedSessions=new Map();
  let closed=false,last=-Infinity;
  function wipe(entry){entry.secret.fill(0);}
  function removeLeases(predicate){for(const [lease,record] of leases)if(predicate(record))leases.delete(lease);}
  function clearConsent(record){
    if(record.approved&&record.entry.consent===record.consent)record.entry.consent=null;
  }
  function dropPreview(handle,record){previews.delete(handle);clearConsent(record);}
  function removePreviews(predicate){for(const [handle,record] of previews)if(predicate(record))dropPreview(handle,record);}
  function abortActive(predicate){for(const record of active)if(predicate(record))record.controller.abort();}
  function invalidate(entry,except){
    removeLeases(record=>record.entry===entry);
    removePreviews(record=>record.entry===entry&&record!==except);
    abortActive(record=>record.entry===entry);
  }
  function removeEntry(key){
    const entry=entries.get(key);
    if(entry){entries.delete(key);wipe(entry);entry.consent=null;invalidate(entry);}
  }
  function hasRoom(k){
    return leases.size+previews.size<MAX_LEASES&&
      [...leases.values(),...previews.values()].filter(r=>r.scope===k).length<MAX_SCOPE_LEASES;
  }
  function shutdown(){
    closed=true;
    for(const entry of entries.values())wipe(entry);
    entries.clear();leases.clear();previews.clear();blockedUsers.clear();blockedSessions.clear();rate.shutdown();
    abortActive(()=>true);
    return result('BYOK_CLOSED');
  }
  function clock(){
    let stamp;
    try{stamp=now();}catch{shutdown();return null;}
    if(typeof stamp!=='number'||!Number.isFinite(stamp)||stamp<0||stamp>Number.MAX_SAFE_INTEGER-3600000||stamp<last){shutdown();return null;}
    last=stamp;
    // Both registries are pruned before any lookup; equality at expiry is stale.
    removeLeases(record=>record.expires<=stamp);removePreviews(record=>record.expires<=stamp);return stamp;
  }
  function scope(principal,allowBlocked=false){
    if(closed)return null;
    let id;
    try{id=identity(principal);}catch{return null;}
    if(!allowBlocked&&(blockedUsers.has(id.user)||blockedSessions.has(id.session)))return null;
    return id;
  }
  function setKey(principal,providerId,key){
    const id=scope(principal);
    if(!id||!provider(providerId))return unavailable();
    if(!validKey(key))return result('INVALID_PROVIDER_KEY');
    if(clock()===null||closed)return unavailable();
    const k=id.key(providerId);
    if(!entries.has(k)&&entries.size>=MAX_ENTRIES)return result('BYOK_CAPACITY');
    let bytes;
    try{bytes=Buffer.from(key,'utf8');}catch{return unavailable();}
    // Publish the replacement before notifying an abort listener. A nested
    // explicit rekey must wipe this replacement rather than be overwritten.
    const previous=entries.get(k);
    entries.set(k,{user:id.user,session:id.session,secret:bytes,consent:null});
    if(previous){wipe(previous);previous.consent=null;invalidate(previous);}
    return result('BYOK_KEY_SET');
  }
  function grantConsent(principal,selection){
    const id=scope(principal);if(!id)return unavailable();
    const selected=binding(selection);
    if(!selected||clock()===null||closed)return unavailable();
    const entry=entries.get(id.key(selected.providerId));
    if(!entry)return unavailable();
    // Identity of this frozen binding is the in-memory consent generation.
    entry.consent=selected;invalidate(entry);
    return result('BYOK_CONSENT_GRANTED');
  }
  function issue(principal,selection){
    const id=scope(principal);if(!id)return unavailable();
    const selected=binding(selection);if(!selected)return unavailable();
    const stamp=clock();if(stamp===null||closed)return unavailable();
    const k=id.key(selected.providerId),entry=entries.get(k);
    if(!entry||entry.consent?.projection===true||!sameBinding(entry.consent,selected))return unavailable();
    if(!hasRoom(k))
      return result('BYOK_CAPACITY');
    // Genuine handles are object identities, non-serializable as usable
    // authority. No key/session/model IDs or bearer text on the handle.
    const lease=Object.freeze(Object.create(null));
    leases.set(lease,{scope:k,session:id.session,entry,consent:entry.consent,expires:stamp+LEASE_MS});
    return result('BYOK_LEASE_ISSUED',{lease});
  }
  function claim(principal,lease){
    const id=scope(principal);if(!id)return unavailable();
    const stamp=clock();if(stamp===null||closed)return unavailable();
    const record=leases.get(lease);
    // Scope already encodes session identity; retain the explicit session
    // comparison as a defense in depth rather than an independent invariant.
    if(!record||record.session!==id.session||record.scope!==id.key(record.consent.providerId))return unavailable();
    // Consume a correctly scoped lease even on later refusal. No replay after
    // rate-limit or stale state; a new deliberate attempt requires new admission.
    leases.delete(lease);
    const entry=entries.get(record.scope);
    // clock() prunes expires <= stamp before lookup; the explicit expiry
    // comparison remains a defense if the registry implementation changes.
    if(!entry||entry!==record.entry||entry.consent!==record.consent||record.expires<=stamp)return unavailable();
    const admission=rate.claim(principal); // single admission; never invokes a provider
    if(rate.status().closed){shutdown();return unavailable();}
    return admission;
  }
  const notDispatched=(code='BYOK_UNAVAILABLE',extra={})=>result(code,{...extra,transmission:'NOT_DISPATCHED'});
  const unknown=()=>result('REMOTE_TRANSMISSION_UNKNOWN',{transmission:'UNKNOWN'});
  function sameRecord(id,record){
    return !!record&&record.session===id.session&&record.scope===id.key('openai');
  }
  function stable(id,record){
    return !closed&&!blockedUsers.has(id.user)&&!blockedSessions.has(id.session)&&
      entries.get(record.scope)===record.entry;
  }
  function snapshot(principal,selected,request){
    if(!readOwn||!selected||selected.providerId!=='openai')return null;
    try{return project(readOwn,principal,selected,request);}catch{return null;}
  }
  function unchanged(record,principal,selection,request){
    const selected=binding(selection);
    if(!sameBinding(record.selected,selected))return false;
    const candidate=snapshot(principal,selected,request);
    return !!candidate&&sameProjection(record.projection,candidate);
  }
  function sameCurrentProjection(record,principal){
    const current=snapshot(principal,record.selected,record.projection.request);
    return !!current&&sameProjection(record.projection,current);
  }
  function containsSecret(text,bytes){
    // Do not return reflected credential material as an answer or preview.
    const variants=[bytes.toString('utf8'),bytes.toString('base64'),bytes.toString('base64url'),
      bytes.toString('hex'),createHash('sha256').update(bytes).digest('hex')];
    return variants.some(variant=>variant.length&&text.includes(variant));
  }
  function preview(principal,selection,request){
    const id=scope(principal),selected=binding(selection);
    if(!readOwn||!id||!selected||selected.providerId!=='openai'||clock()===null)return unavailable();
    const k=id.key('openai'),entry=entries.get(k);
    if(!entry)return unavailable();
    const projection=snapshot(principal,selected,request),stamp=clock();
    if(!projection||stamp===null||!stable(id,{scope:k,entry})||containsSecret(projection.serialized,entry.secret))
      return unavailable();
    // Choosing a different projection invalidates prior staged consent even
    // before approving the new preview. Identical unapproved handles stay bounded.
    const differs=record=>record.entry===entry&&(!sameBinding(record.selected,selected)||!sameProjection(record.projection,projection));
    if([...previews.values()].some(r=>r.approved&&differs(r))||[...active].some(differs)){
      entry.consent=null;invalidate(entry);
      if(!stable(id,{scope:k,entry}))return unavailable();
    }
    if(!hasRoom(k))return result('BYOK_CAPACITY');
    const handle=Object.freeze(Object.create(null));
    previews.set(handle,{scope:k,session:id.session,entry,selected,projection,expires:stamp+LEASE_MS,approved:false,consent:null});
    return result('BYOK_PREVIEW',{handle,url:projection.url,model:selected.model,
      contextScope:selected.contextScope,messages:projection.messages});
  }
  function approvePreview(principal,handle,selection,request){
    const id=scope(principal);
    if(!id||clock()===null)return unavailable();
    const record=previews.get(handle);
    if(!sameRecord(id,record))return unavailable();
    if(record.approved||!stable(id,record)||!unchanged(record,principal,selection,request)||
       clock()===null||previews.get(handle)!==record||!stable(id,record)){
      dropPreview(handle,record);return unavailable();
    }
    const consent=Object.freeze({...record.selected,projection:true});
    record.approved=true;record.consent=consent;record.entry.consent=consent;
    invalidate(record.entry,record);
    if(!stable(id,record)||previews.get(handle)!==record||record.entry.consent!==consent)return unavailable();
    return result('BYOK_PREVIEW_APPROVED');
  }
  function stillApproved(id,record){
    return stable(id,record)&&record.entry.consent===record.consent&&record.approved;
  }
  async function dispatch(principal,handle,selection,request,budget){
    const id=scope(principal);
    if(!readOwn||!id||clock()===null)return notDispatched();
    const record=previews.get(handle);
    if(!sameRecord(id,record))return notDispatched();
    // Consume correctly scoped handle for every attempt, successful or refused.
    // Re-read only trusted scoped data; no async gap from final check to wire.
    if(!stillApproved(id,record)||!unchanged(record,principal,selection,request)||
       clock()===null||previews.get(handle)!==record||!stillApproved(id,record)){
      dropPreview(handle,record);return notDispatched();
    }
    previews.delete(handle);
    let callerDeadline=Infinity,callerSignal;
    if(budget!==undefined){
      try{
        if(!budget||typeof budget!=='object'||types.isProxy(budget)||![Object.prototype,null].includes(Object.getPrototypeOf(budget)))throw Error();
        const d=Object.getOwnPropertyDescriptors(budget);
        if(Reflect.ownKeys(d).some(k=>!['deadline','signal'].includes(k))||
           Object.values(d).some(x=>!Object.hasOwn(x,'value')))throw Error();
        if(Object.hasOwn(d,'deadline')){
          callerDeadline=d.deadline.value;
          if(typeof callerDeadline!=='number'||!Number.isFinite(callerDeadline))throw Error();
        }
        if(Object.hasOwn(d,'signal')){
          callerSignal=d.signal.value;if(!(callerSignal instanceof AbortSignal))throw Error();
        }
      }catch{clearConsent(record);return notDispatched();}
    }
    const deadline=Math.min(performance.now()+timeoutMs,callerDeadline);
    if(deadline<=performance.now()||callerSignal?.aborted){clearConsent(record);return notDispatched();}
    if(active.size>=2||[...active].some(r=>r.user===id.user)){clearConsent(record);return notDispatched('REMOTE_BUSY');}
    let authorization;
    try{authorization=Buffer.concat([Buffer.from('Bearer '),record.entry.secret]);}
    catch{clearConsent(record);return notDispatched();}
    const controller=new AbortController(),running={...record,user:id.user,controller};
    let admission;
    try{admission=rate.claim(principal);}
    catch{authorization.fill(0);clearConsent(record);return notDispatched();}
    if(rate.status().closed){authorization.fill(0);shutdown();return notDispatched();}
    if(admission.code!=='BYOK_ADMITTED'){
      authorization.fill(0);clearConsent(record);return notDispatched(admission.code,admission.retryAfterSeconds===undefined?{}:{retryAfterSeconds:admission.retryAfterSeconds});
    }
    if(!stillApproved(id,record)||callerSignal?.aborted||performance.now()>=deadline){authorization.fill(0);clearConsent(record);return notDispatched();}
    active.add(running);
    let timer,onAbort;
    const fromCaller=()=>controller.abort();
    callerSignal?.addEventListener('abort',fromCaller,{once:true});
    if(callerSignal?.aborted)fromCaller();
    const interrupted=new Promise(resolve=>{
      onAbort=()=>resolve({failed:true});
      controller.signal.addEventListener('abort',onAbort,{once:true});
      timer=setTimeout(()=>controller.abort(),Math.max(0,deadline-performance.now()));
      if(controller.signal.aborted)onAbort();
    });
    let operation;
    try{
      operation=Promise.resolve(wire(Object.freeze({url:record.projection.url,method:'POST',
        headers:Object.freeze({'content-type':'application/json',authorization}),
        body:record.projection.serialized,signal:controller.signal,deadline})));
    }catch{
      operation=Promise.reject(new Error('REMOTE_TRANSMISSION_UNKNOWN'));
    }finally{authorization.fill(0);}
    // Keep the occupied slot until even an uncooperative primitive settles.
    // An abort or timeout never authorizes another attempt automatically.
    const observed=operation.then(value=>({value}),()=>({failed:true}));
    let settled=false,finished=false;
    const release=()=>{if(settled&&finished)active.delete(running);};
    observed.then(()=>{settled=true;release();});
    try{
      const outcome=await Promise.race([observed,interrupted]);
      if(outcome.failed)return unknown();
      // Only the trusted native wire may attest it stopped before HTTP
      // initiation; arbitrary provider exceptions remain UNKNOWN.
      try{
        if(field(outcome.value,'transmission')==='NOT_DISPATCHED'&&Reflect.ownKeys(outcome.value).length===2){
          const code=field(outcome.value,'code');
          if(['REMOTE_REQUEST_INVALID','REMOTE_DNS_DENIED','REMOTE_DNS_FAILED','REMOTE_PRE_DISPATCH_TIMEOUT','REMOTE_PRE_DISPATCH_ABORTED'].includes(code))
            return notDispatched(code);
        }
      }catch{}
      let httpStatus;
      try{httpStatus=field(outcome.value,'status');}catch{return unknown();}
      if(!Number.isInteger(httpStatus)||httpStatus<200||httpStatus>599)return unknown();
      if(performance.now()>=deadline||controller.signal.aborted||!stillApproved(id,record)||
         !sameCurrentProjection(record,principal)||
         performance.now()>=deadline||!stillApproved(id,record))return result('REMOTE_STALE',{transmission:'SENT'});
      if(httpStatus===401)return result('REMOTE_AUTH_FAILED',{transmission:'SENT'});
      if(httpStatus===429)return result('REMOTE_PROVIDER_RATE_LIMITED',{transmission:'SENT'});
      if(httpStatus!==200)return result('REMOTE_PROVIDER_FAILED',{transmission:'SENT'});
      let answer;
      try{
        // The trusted wire returns normalized text only, not provider JSON,
        // messages, tools, redirects, or arbitrary response metadata.
        if(Reflect.ownKeys(outcome.value).length!==2)throw new Error('REMOTE_RESPONSE_INVALID');
        answer=field(outcome.value,'answer');
      }catch{return result('REMOTE_PROVIDER_FAILED',{transmission:'SENT'});}
      if(typeof answer!=='string'||!answer.trim()||!answer.isWellFormed()||answer.length>ANSWER_LIMIT||
         containsSecret(answer,record.entry.secret))return result('REMOTE_PROVIDER_FAILED',{transmission:'SENT'});
      return result('REMOTE_ANSWER',{transmission:'SENT',answer});
    }finally{
      clearTimeout(timer);controller.signal.removeEventListener('abort',onAbort);callerSignal?.removeEventListener('abort',fromCaller);
      clearConsent(record);finished=true;release();
    }
  }
  function revoke(principal,providerId){
    const id=scope(principal);if(!id||!provider(providerId))return unavailable();
    removeEntry(id.key(providerId));return result('BYOK_REVOKED');
  }
  function block(principal,kind){
    const id=scope(principal,true);if(!id)return unavailable();
    const isSession=kind==='session',target=isSession?blockedSessions:blockedUsers,key=isSession?id.session:id.user;
    if(isSession&&blockedUsers.has(id.user))return result('BYOK_LOGGED_OUT');
    if(!isSession&&blockedUsers.has(id.user))return result('BYOK_DISABLED');
    if(!isSession&&blockedSessions.has(id.session))return unavailable();
    if(!isSession){
      // A user fence subsumes all that user's session fences. There is no
      // intervening await: no revoked identity can be revived by compaction.
      for(const [session,user] of blockedSessions)if(user===id.user)blockedSessions.delete(session);
    }
    if(!target.has(key)&&blockedUsers.size+blockedSessions.size>=MAX_TOMBSTONES)
      return shutdown(); // never evict a live fence and silently re-enable it
    if(isSession)blockedSessions.set(key,id.user);else blockedUsers.add(key);
    for(const [entryKey,entry] of entries)if(entry[kind]===key)removeEntry(entryKey);
    return result(kind==='session'?'BYOK_LOGGED_OUT':'BYOK_DISABLED');
  }
  function status(principal,providerId){
    const id=scope(principal,true);if(!id||!provider(providerId)||previews.size&&clock()===null)return unavailable();
    const entry=entries.get(id.key(providerId));
    return result('BYOK_STATUS',{keyPresent:!!entry,consentActive:!!entry?.consent});
  }
  function stats(){
    return Object.freeze({entries:entries.size,pendingLeases:leases.size,
      pendingPreviews:previews.size,activeDispatches:active.size,
      blockedUsers:blockedUsers.size,blockedSessions:blockedSessions.size,closed,rate:rate.status()});
  }
  return Object.freeze({setKey,grantConsent,issue,claim,preview,approvePreview,dispatch,revoke,logout:p=>block(p,'session'),
    disable:p=>block(p,'user'),shutdown,status,stats});
}
module.exports={createByokSessionGrants};
