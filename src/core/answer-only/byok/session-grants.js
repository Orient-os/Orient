'use strict';

const {assertPersistencePrincipal}=require('../../security/persistence-principal');
const catalog=require('../../model/provider-catalog');
const {createRateAdmission}=require('./rate-admission');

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
    if(!selection||typeof selection!=='object'||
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
// Internal only: deliberately no secret getter, callback exposing bytes,
// network import or production consumer. The future reviewed transport
// must extend this boundary, not introduce a global key or bypass consent.
// Construct exactly once per future Runtime and bind session lifecycle at
// trusted authentication ingress. The clock is a trusted test/composition
// dependency, not a client field.
function createByokSessionGrants({now=()=>performance.now()}={}){
  if(typeof now!=='function')throw new TypeError('BYOK_CLOCK_REQUIRED');
  const rate=createRateAdmission({now}),entries=new Map(),leases=new Map(),
    blockedUsers=new Set(),blockedSessions=new Map();
  let closed=false,last=-Infinity;
  function wipe(entry){entry.secret.fill(0);}
  function removeLeases(predicate){for(const [lease,record] of leases)if(predicate(record))leases.delete(lease);}
  function removeEntry(key){
    const entry=entries.get(key);
    if(entry){wipe(entry);entries.delete(key);removeLeases(record=>record.entry===entry);}
  }
  function shutdown(){
    closed=true;
    for(const entry of entries.values())wipe(entry);
    entries.clear();leases.clear();blockedUsers.clear();blockedSessions.clear();rate.shutdown();
    return result('BYOK_CLOSED');
  }
  function clock(){
    let stamp;
    try{stamp=now();}catch{shutdown();return null;}
    if(typeof stamp!=='number'||!Number.isFinite(stamp)||stamp<0||stamp>Number.MAX_SAFE_INTEGER-3600000||stamp<last){shutdown();return null;}
    last=stamp;removeLeases(record=>record.expires<=stamp);return stamp;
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
    removeEntry(k); // successful replacement invalidates consent and all leases
    entries.set(k,{user:id.user,session:id.session,secret:bytes,consent:null});
    return result('BYOK_KEY_SET');
  }
  function grantConsent(principal,selection){
    const id=scope(principal);if(!id)return unavailable();
    const selected=binding(selection);
    if(!selected||clock()===null||closed)return unavailable();
    const entry=entries.get(id.key(selected.providerId));
    if(!entry)return unavailable();
    removeLeases(record=>record.entry===entry);
    // Identity of this frozen binding is the in-memory consent generation.
    entry.consent=selected;
    return result('BYOK_CONSENT_GRANTED');
  }
  function issue(principal,selection){
    const id=scope(principal);if(!id)return unavailable();
    const selected=binding(selection);if(!selected)return unavailable();
    const stamp=clock();if(stamp===null||closed)return unavailable();
    const k=id.key(selected.providerId),entry=entries.get(k);
    if(!entry||!sameBinding(entry.consent,selected))return unavailable();
    if(leases.size>=MAX_LEASES||[...leases.values()].filter(r=>r.scope===k).length>=MAX_SCOPE_LEASES)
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
    if(!record||record.session!==id.session||record.scope!==id.key(record.consent.providerId))return unavailable();
    // Consume a correctly scoped lease even on later refusal. No replay after
    // rate-limit or stale state; a new deliberate attempt requires new admission.
    leases.delete(lease);
    const entry=entries.get(record.scope);
    if(!entry||entry!==record.entry||entry.consent!==record.consent||record.expires<=stamp)return unavailable();
    const admission=rate.claim(principal); // single admission; never invokes a provider
    if(rate.status().closed){shutdown();return unavailable();}
    return admission;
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
    const id=scope(principal,true);if(!id||!provider(providerId))return unavailable();
    const entry=entries.get(id.key(providerId));
    return result('BYOK_STATUS',{keyPresent:!!entry,consentActive:!!entry?.consent});
  }
  function stats(){
    return Object.freeze({entries:entries.size,pendingLeases:leases.size,
      blockedUsers:blockedUsers.size,blockedSessions:blockedSessions.size,closed,rate:rate.status()});
  }
  return Object.freeze({setKey,grantConsent,issue,claim,revoke,logout:p=>block(p,'session'),
    disable:p=>block(p,'user'),shutdown,status,stats});
}
module.exports={createByokSessionGrants};
