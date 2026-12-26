'use strict';

const {randomBytes,createHmac,timingSafeEqual}=require('node:crypto');
const {createPersistencePrincipal}=require('../../../core/security/persistence-principal');
const {validateLocalRuntimeRequest}=require('../browser-runtime-origin-policy');
const {isUserChatLifecycle}=require('../../../core/answer-only/user-chat-lifecycle');

const MAX_BODY_BYTES=4096,MAX_TURN_BODY_BYTES=32768,BODY_TIMEOUT_MS=5000;
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const TAG=/^[a-f0-9]{64}$/;
const SINGLE_HEADERS=new Set(['cookie','host','origin','sec-fetch-site','x-orient-csrf','x-orient-user-chat-session','x-orient-user-chat-init','content-type','content-length','transfer-encoding']);
const deny=(status,code,authenticationOutcome='not_evaluated')=>Object.freeze({ok:false,status,code,authenticationOutcome});
function singleSecurityHeaders(req){
  if(!Array.isArray(req.rawHeaders))return false;
  const seen=new Set();
  for(let i=0;i<req.rawHeaders.length;i+=2){
    const name=String(req.rawHeaders[i]).toLowerCase();
    if(!SINGLE_HEADERS.has(name))continue;
    if(seen.has(name))return false;
    seen.add(name);
  }
  return true;
}
function localOrigin(req,requireOrigin){
  if(!singleSecurityHeaders(req))return false;
  const site=req.headers['sec-fetch-site'];
  if(site!==undefined&&site!=='same-origin'&&site!=='none')return false;
  return validateLocalRuntimeRequest(req,{requireOrigin}).ok===true;
}
function ordinaryCookie(req){
  const raw=req.headers.cookie;
  if(typeof raw!=='string')return false;
  let count=0;
  for(const part of raw.split(';')){
    const segment=part.trim(),name=segment.split('=',1)[0].trim();
    if(name==='orient_owner_session')return false;
    if(name==='orient_user_session'){
      count++;
      if(!/^orient_user_session=[A-Za-z0-9_-]{43}$/.test(segment))return false;
    }
  }
  return count===1;
}
function equal(value,expected,regex){
  return typeof value==='string'&&typeof expected==='string'&&value.length===expected.length&&regex.test(value)&&regex.test(expected)&&
    timingSafeEqual(Buffer.from(value,'utf8'),Buffer.from(expected,'utf8'));
}
function utf8Body(req,maxBytes){
  return new Promise(resolve=>{
    let ended=false,size=0,timer;
    const chunks=[];
    const ignoreError=()=>{};
    function settle(result){
      if(ended)return;
      ended=true;clearTimeout(timer);
      req.removeListener('data',data);req.removeListener('end',end);
      req.removeListener('error',bad);req.removeListener('aborted',bad);req.removeListener('close',close);
      chunks.length=0;
      if(!req.complete&&!req.destroyed){
        // The future HTTP caller must close the connection after a rejected
        // body. Do not buffer additional bytes or surface raw stream errors.
        req.on('error',ignoreError);req.once('close',()=>req.removeListener('error',ignoreError));
        req.resume();
      }
      resolve(result);
    }
    function data(chunk){
      if(ended)return;
      if(!Buffer.isBuffer(chunk)){settle(deny(400,'USER_BODY_INVALID'));return;}
      size+=chunk.length;
      if(size>maxBytes){settle(deny(413,'USER_BODY_TOO_LARGE'));return;}
      chunks.push(chunk);
    }
    function end(){
      try{
        const body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks,size));
        settle(Object.freeze({ok:true,body}));
      }catch{settle(deny(400,'USER_BODY_INVALID'));}
    }
    function bad(){settle(deny(400,'USER_BODY_INVALID'));}
    function close(){if(!ended)bad();}
    req.on('data',data);req.once('end',end);req.once('error',bad);req.once('aborted',bad);req.once('close',close);
    timer=setTimeout(()=>settle(deny(408,'USER_BODY_TIMEOUT')),BODY_TIMEOUT_MS);
    if(req.aborted||req.destroyed||req.readableEnded)bad();
  });
}

// Internal trust boundary. Only a currently authenticated ordinary user
// resolver and the server-configured tenant are used. The mutation guard
// validates bounded bodies before the caller validates the operation and
// rechecks the current session; the caller closes rejected connections.
function createUserAnswerSessionGuard({userSessionResolver,tenantId,lifecycle=null}={}){
  if(typeof userSessionResolver!=='function'||typeof tenantId!=='string')throw new TypeError('USER_CHAT_CONFIG_INVALID');
  if(lifecycle!==null&&!isUserChatLifecycle(lifecycle))throw new TypeError('USER_CHAT_CONFIG_INVALID');
  const tagKey=randomBytes(32);
  function authenticate(req){
    if(!localOrigin(req,false))return deny(403,'USER_ORIGIN_REJECTED','csrf_rejected');
    if(!ordinaryCookie(req))return deny(401,'USER_AUTH_REQUIRED','unauthenticated');
    try{
      const s=userSessionResolver(req);
      const csrfToken=s?.csrfToken;
      if(typeof csrfToken!=='string'||!TOKEN.test(csrfToken))return deny(401,'USER_AUTH_REQUIRED','unauthenticated');
      const principal=createPersistencePrincipal({tenantId,userId:s.userId,sessionId:s.sessionId,role:'user'});
      if(!principal.tenantId.isWellFormed()||!principal.userId.isWellFormed()||!principal.sessionId.isWellFormed())
        return deny(401,'USER_AUTH_REQUIRED','unauthenticated');
      if(lifecycle&&!lifecycle.canAuthenticate(principal,s.expiresAt))return deny(401,'USER_AUTH_REQUIRED','unauthenticated');
      const sessionTag=createHmac('sha256',tagKey).update(JSON.stringify([principal.tenantId,principal.userId,principal.sessionId])).digest('hex');
      return Object.freeze({ok:true,principal,sessionTag,csrfToken,expiresAt:s.expiresAt,authenticationOutcome:'authenticated'});
    }catch{return deny(401,'USER_AUTH_REQUIRED','unauthenticated');}
  }
  function verifyMutationIdentity(req){
    if(!localOrigin(req,true))return deny(403,'USER_ORIGIN_REJECTED','csrf_rejected');
    const verified=authenticate(req);
    if(!verified.ok)return verified;
    if(!equal(req.headers['x-orient-user-chat-session'],verified.sessionTag,TAG))
      return deny(401,'USER_AUTH_REQUIRED','unauthenticated');
    if(!equal(req.headers['x-orient-csrf'],verified.csrfToken,TOKEN))
      return deny(403,'USER_CSRF_REJECTED','csrf_rejected');
    return verified;
  }
  async function verifyMutation(req,maxBytes=MAX_BODY_BYTES){
    if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_TURN_BODY_BYTES)throw new TypeError('USER_CHAT_CONFIG_INVALID');
    if(!['POST','PUT','PATCH','DELETE'].includes(req.method))return deny(405,'METHOD_NOT_ALLOWED');
    if(!localOrigin(req,true))return deny(403,'USER_ORIGIN_REJECTED','csrf_rejected');
    const type=req.headers['content-type'];
    if(typeof type!=='string'||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type))
      return deny(415,'USER_CONTENT_TYPE_REJECTED');
    const length=req.headers['content-length'];
    if(length!==undefined){
      if(typeof length!=='string'||!/^\d+$/.test(length))return deny(400,'USER_BODY_INVALID');
      if(Number(length)>maxBytes)return deny(413,'USER_BODY_TOO_LARGE');
    }
    // Body first; a session may be revoked while the bytes are arriving.
    const body=await utf8Body(req,maxBytes);
    if(!body.ok)return body;
    const verified=verifyMutationIdentity(req);
    if(!verified.ok)return verified;
    // Caller validates the exact operation shape and rechecks the current
    // session immediately before a synchronous store operation.
    return Object.freeze({ok:true,principal:verified.principal,sessionTag:verified.sessionTag,body:body.body,authenticationOutcome:'authenticated'});
  }
  // Separate domain for explicit, process-local session initialization.
  // It confers no authority without current auth and the matching tag.
  const initTag=verified=>createHmac('sha256',tagKey).update('initialized:'+verified.sessionTag).digest('hex');
  const initProof=Object.freeze({
    issue:initTag,
    verify(verified,req){
      return equal(req.headers['x-orient-user-chat-session'],verified.sessionTag,TAG)&&
        equal(req.headers['x-orient-user-chat-init'],initTag(verified),TAG);
    }
  });
  return Object.freeze({authenticate,verifyMutation,verifyMutationIdentity,initProof});
}

function sessionRoute(guard){
  return req=>{
    if(req.method!=='GET')return deny(405,'METHOD_NOT_ALLOWED');
    if(req.url!=='/api/v1/user/chat/session')return deny(400,'USER_REQUEST_TARGET_REJECTED');
    if(req.headers['transfer-encoding']!==undefined||
       (req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))
      return deny(400,'USER_BODY_INVALID');
    const result=guard.authenticate(req);
    if(!result.ok)return result;
    // Strict response projection. The principal, raw cookie and identities
    // are never returned, nor is this a claim that chat inference is ready.
    return Object.freeze({ok:true,status:200,authenticationOutcome:'authenticated',payload:Object.freeze({
      apiVersion:1,code:'USER_CHAT_SESSION_OK',sessionTag:result.sessionTag,csrfToken:result.csrfToken,
      stage:'AUTH_ONLY',answerReady:false
    })});
  };
}
function createUserAnswerSessionRoute(options){
  return sessionRoute(createUserAnswerSessionGuard(options));
}
function createUserAnswerRoutes(options){
  const guard=createUserAnswerSessionGuard(options);
  if(typeof options.storeAccess==='function'&&!isUserChatLifecycle(options.lifecycle))throw new TypeError('USER_CHAT_CONFIG_INVALID');
  return Object.freeze({
    session:sessionRoute(guard),
    turn:typeof options.storeAccess==='function'
      ? require('./user-answer-turn.routes').createUserAnswerTurnRoute({guard,storeAccess:options.storeAccess,maxTurnBytes:MAX_TURN_BODY_BYTES,initProof:guard.initProof,lifecycle:options.lifecycle,personalDraft:options.personalDraft})
      : null
  });
}
module.exports={createUserAnswerSessionGuard,createUserAnswerSessionRoute,createUserAnswerRoutes};
