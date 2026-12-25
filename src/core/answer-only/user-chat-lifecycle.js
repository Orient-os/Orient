'use strict';

const {assertPersistencePrincipal}=require('../security/persistence-principal');
const {IncomingMessage,ServerResponse}=require('node:http');
const leases=new WeakMap();
const issuers=new WeakSet();
const key=(...parts)=>JSON.stringify(parts);
const scope=p=>key(p.tenantId,p.userId);
const sessionKey=p=>key(p.tenantId,p.userId,p.sessionId);
function same(a,b){return a.tenantId===b.tenantId&&a.userId===b.userId&&a.sessionId===b.sessionId&&b.role==='user';}

// Only an issuer-created, still registered lease can authorize a mutation.
// The check is synchronous and includes the authoritative absolute expiry;
// a delayed timer cannot authorize a late wire or store transition.
function isChatLeaseCurrent(lease,principal){
  const e=leases.get(lease);
  if(!e||!e.live||e.controller.signal.aborted)return false;
  if(principal!==undefined){
    try{if(!same(e.principal,assertPersistencePrincipal(principal)))return false;}catch{return false;}
  }
  return e.valid();
}
function createUserChatLifecycle({tenantId}={}){
  if(typeof tenantId!=='string'||!tenantId)throw new TypeError('USER_CHAT_CONFIG_INVALID');
  const active=new Set(),generations=new Map(),blocked=new Set(),revoking=new Set();
  let stopping=false;
  const generation=k=>generations.get(k)??0;
  function canAuthenticate(principal,expiresAt){
    try{assertPersistencePrincipal(principal);}catch{return false;}
    const k=scope(principal);
    return principal.role==='user'&&principal.tenantId===tenantId&&!stopping&&!blocked.has(k)&&
      !revoking.has(k)&&!revoking.has(sessionKey(principal))&&Number.isSafeInteger(expiresAt)&&Date.now()<expiresAt;
  }
  function release(lease){
    const e=leases.get(lease);
    if(!e||!active.has(e))return;
    e.live=false;active.delete(e);leases.delete(lease);clearTimeout(e.timer);
    e.external?.removeEventListener('abort',e.fromCaller);
    e.controller.abort();
  }
  function acquire(principal,expiresAt,external,transport=null){
    if(!canAuthenticate(principal,expiresAt)||!(external instanceof AbortSignal)||external.aborted||active.size>=256)return null;
    if(transport!==null&&(!(transport.req instanceof IncomingMessage)||!(transport.res instanceof ServerResponse)))return null;
    // Observed socket destruction can precede delivery of the close event.
    // Read real Node transport state synchronously at admission and commit.
    const connected=()=>transport===null||(!transport.req.aborted&&!transport.req.socket.destroyed&&!transport.res.destroyed&&!transport.res.writableEnded);
    if(!connected())return null;
    const k=scope(principal),epoch=generation(k),controller=new AbortController();
    const lease=Object.freeze({signal:controller.signal});
    const e={principal,controller,external,live:true,lease,
      valid:()=>canAuthenticate(principal,expiresAt)&&generation(k)===epoch&&connected()};
    e.fromCaller=()=>controller.abort();
    leases.set(lease,e);active.add(e);
    external.addEventListener('abort',e.fromCaller,{once:true});
    e.timer=setTimeout(()=>controller.abort(),Math.max(0,Math.min(2147483647,expiresAt-Date.now())));
    e.timer.unref?.();
    if(external.aborted||!e.valid()){release(lease);return null;}
    return lease;
  }
  function revokeSession(userId,sessionId){
    const k=key(tenantId,userId,sessionId);
    if(revoking.has(k))return;
    revoking.add(k);
    try{
      for(const e of [...active])if(sessionKey(e.principal)===k)e.controller.abort();
    }finally{revoking.delete(k);}
  }
  function revokeAccount(userId,{uncertain=false}={}){
    const k=key(tenantId,userId);
    // Generation invalidation precedes all synchronous abort callbacks.
    generations.set(k,generation(k)+1);
    if(uncertain)blocked.add(k);
    if(revoking.has(k))return;
    revoking.add(k);
    try{
      for(const e of [...active])if(scope(e.principal)===k)e.controller.abort();
    }finally{revoking.delete(k);}
  }
  function stopAll(){
    stopping=true;
    for(const e of [...active])e.controller.abort();
  }
  const issuer=Object.freeze({canAuthenticate,acquire,release,revokeSession,revokeAccount,stopAll});
  issuers.add(issuer);return issuer;
}
function isUserChatLifecycle(value){return issuers.has(value);}
module.exports={createUserChatLifecycle,isUserChatLifecycle,isChatLeaseCurrent};
