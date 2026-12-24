'use strict';

const {assertPersistencePrincipal}=require('../../security/persistence-principal');
const MINUTE=60000,HOUR=3600000,USER_MINUTE=6,USER_HOUR=30,RUNTIME_MINUTE=12,RUNTIME_HOUR=60,MAX_SCOPES=256;
const result=(code,extra={})=>Object.freeze({code,...extra});

function userKey(principal){
  const p=assertPersistencePrincipal(principal);
  if(p.role!=='user'||!p.tenantId.isWellFormed()||!p.userId.isWellFormed()||!p.sessionId.isWellFormed())throw new Error('BYOK_UNAVAILABLE');
  return JSON.stringify([p.tenantId,p.userId]);
}
// No timers, queues, wall-clock/client time or external calls. One instance
// per future Runtime. A claim represents one irrevocable transport admission;
// the current library has no transport consumer.
function createRateAdmission({now=()=>performance.now()}={}){
  if(typeof now!=='function')throw new TypeError('BYOK_CLOCK_REQUIRED');
  const users=new Map(),runtime=[];let last=-Infinity,closed=false;
  function shutdown(){closed=true;users.clear();runtime.length=0;return result('BYOK_CLOSED');}
  function clock(){
    let stamp;
    try{stamp=now();}catch{shutdown();return null;}
    if(typeof stamp!=='number'||!Number.isFinite(stamp)||stamp<0||stamp>Number.MAX_SAFE_INTEGER-HOUR||stamp<last){shutdown();return null;}
    last=stamp;return stamp;
  }
  function prune(list,stamp){while(list.length&&stamp-list[0]>=HOUR)list.shift();}
  function pruneAll(stamp){
    prune(runtime,stamp);
    for(const [key,list] of users){prune(list,stamp);if(!list.length)users.delete(key);}
  }
  function until(list,stamp,window,limit){
    const active=list.filter(t=>stamp-t<window);
    return active.length>=limit?active[active.length-limit]+window-stamp:0;
  }
  function claim(principal){
    if(closed)return result('BYOK_UNAVAILABLE');
    let key;
    try{key=userKey(principal);}catch{return result('BYOK_UNAVAILABLE');}
    const stamp=clock();if(stamp===null||closed)return result('BYOK_UNAVAILABLE');
    pruneAll(stamp);
    const existing=users.get(key),list=existing||[];
    let wait=Math.max(until(list,stamp,MINUTE,USER_MINUTE),until(list,stamp,HOUR,USER_HOUR),
      until(runtime,stamp,MINUTE,RUNTIME_MINUTE),until(runtime,stamp,HOUR,RUNTIME_HOUR));
    if(!existing&&users.size>=MAX_SCOPES){
      // A new scope must wait until an existing record's entire hour expires.
      const next=Math.min(...[...users.values()].map(v=>v.at(-1)+HOUR));
      wait=Math.max(wait,next-stamp);
    }
    if(wait>0)return result('REMOTE_RATE_LIMITED',{retryAfterSeconds:Math.max(1,Math.ceil(wait/1000))});
    if(!existing)users.set(key,list);
    list.push(stamp);runtime.push(stamp);
    return result('BYOK_ADMITTED');
  }
  function status(){return Object.freeze({activeScopes:users.size,attempts:runtime.length,closed});}
  return Object.freeze({claim,status,shutdown});
}
module.exports={createRateAdmission};
