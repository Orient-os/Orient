'use strict';
const {INPUT_LIMIT,ANSWER_LIMIT,validId,isContractError}=require('../../../core/conversations/conversation-aggregate');
const {parseCommand,exact}=require('./user-answer-commands');
const {createDeterministicAnswerCoordinator}=require('../../../core/answer-only/deterministic-coordinator');
const {isChatLeaseCurrent}=require('../../../core/answer-only/user-chat-lifecycle');
const BASE='/api/v1/user/chat';
const LOOKUP=/^\/api\/v1\/user\/chat\/conversations\/([^/]+)\/requests\/([^/]+)$/;
const mutations=new Map([[BASE+'/initialize','initialize'],[BASE+'/tickets','ticket'],[BASE+'/turns','turn'],[BASE+'/turns/cancel','cancel']]);
const result=(status,code,fields={},authenticationOutcome='authenticated',extra={})=>({
  status,payload:{apiVersion:1,code,...fields},authenticationOutcome,...extra
});
const bad=(code='USER_JSON_INVALID')=>result(400,code);
const kindOk=k=>k==='create'||k==='append';
function validate(operation,body){
  if(operation==='initialize')return exact(body,[])?null:'USER_JSON_INVALID';
  if(!kindOk(body.kind))return 'USER_JSON_INVALID';
  if(operation==='ticket'){
    if(body.kind==='create')return exact(body,['kind'])?null:'USER_JSON_INVALID';
    return exact(body,['kind','conversationId'])&&validId(body.conversationId)?null:'USER_JSON_INVALID';
  }
  if(!exact(body,operation==='turn'?['kind','ticket','input']:['kind','ticket'])||
     typeof body.ticket!=='string'||body.ticket.length<1||body.ticket.length>1024)return 'USER_JSON_INVALID';
  if(operation==='turn'&&(!body.input.trim()||body.input.length>INPUT_LIMIT))return 'CONVERSATION_INPUT_INVALID';
  return null;
}
function failure(error,operation){
  let code=isContractError(error)?error.code:'CONVERSATION_STORAGE_UNAVAILABLE';
  let status=503;
  if(['CONVERSATION_TICKET_INVALID','CONVERSATION_INPUT_INVALID','CONVERSATION_REQUEST_INVALID'].includes(code))status=400;
  else if(code==='CONVERSATION_NOT_FOUND')status=404;
  else if(['CONVERSATION_TICKET_USED','CONVERSATION_CREATE_STALE','CONVERSATION_BUSY','CONVERSATION_REQUEST_CONFLICT','CONVERSATION_TURN_CONFLICT','CONVERSATION_QUOTA_EXCEEDED'].includes(code))status=409;
  else if(['CONVERSATION_TICKET_SCOPE_LIMIT','CONVERSATION_TICKET_LIMIT'].includes(code))status=429;
  if(operation==='turn'&&code==='CONVERSATION_STORAGE_UNAVAILABLE')
    return result(503,'ANSWER_RECEIPT_UNKNOWN',{state:'INDETERMINATE'});
  return result(status,code,{},'authenticated',status===429?{retryAfter:1}:{});
}
function createUserAnswerTurnRoute({guard,storeAccess,maxTurnBytes,initProof,lifecycle,personalDraft}){
  // One lazy coordinator bound to the same lifetime-owned store. No
  // provider, readiness option, transport or caller-injected guard exists.
  let coordinator,coordinatorStore;
  const coordinatorFor=store=>{
    if(!coordinator){coordinator=createDeterministicAnswerCoordinator(store);coordinatorStore=store;}
    if(coordinatorStore!==store)throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
    return coordinator;
  };
  return async function handle(req,pathname,context){
    const operation=typeof personalDraft==='function'&&pathname===BASE+'/personal'?'personal':mutations.get(pathname);
    const lookup=LOOKUP.exec(pathname);
    // Malformed / invented namespaces never reach a store or authenticate.
    if(!operation&&(!lookup||!validId(lookup[1])||!validId(lookup[2])))return null;
    const method=lookup?'GET':'POST';
    if(req.method!==method)return result(405,'METHOD_NOT_ALLOWED',{},'not_evaluated',{allow:method,close:true});
    if(req.url!==pathname)return result(400,'USER_REQUEST_TARGET_REJECTED',{},'not_evaluated',{close:true});
    let authenticated,body;
    if(lookup){
      if(req.headers['transfer-encoding']!==undefined||
         (req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))
        return result(400,'USER_BODY_INVALID',{},'not_evaluated',{close:true});
      authenticated=guard.authenticate(req);
      if(!authenticated.ok)return authenticated;
    }else{
      const verified=await guard.verifyMutation(req,operation==='turn'||operation==='personal'?maxTurnBytes:4096);
      if(!verified.ok)return {...verified,close:true};
      try{body=parseCommand(verified.body,operation==='personal'?5:3);}catch{return bad();}
      const invalid=operation==='personal'?require('./personal-command').validate(body):validate(operation,body);
      if(invalid)return bad(invalid);
      // A fresh synchronous authority check directly before the operation.
      authenticated=guard.verifyMutationIdentity(req);
      if(!authenticated.ok)return authenticated;
      if(authenticated.sessionTag!==verified.sessionTag)return result(401,'USER_AUTH_REQUIRED',{},'unauthenticated');
    }
    const p=authenticated.principal;
    const lease=lifecycle.acquire(p,authenticated.expiresAt,context.signal,context.transport);
    if(!lease)return result(401,'USER_AUTH_REQUIRED',{},'unauthenticated');
    context.lease=lease;
    const checkCurrent=()=>{
      if(!isChatLeaseCurrent(lease,p))return result(401,'USER_AUTH_REQUIRED',{},'unauthenticated');
      const current=lookup?guard.authenticate(req):guard.verifyMutationIdentity(req);
      if(!current.ok)return current;
      return current.sessionTag===authenticated.sessionTag&&isChatLeaseCurrent(lease,p)?null:result(401,'USER_AUTH_REQUIRED',{},'unauthenticated');
    };
    context.check=checkCurrent;
    const currentReceipt=response=>checkCurrent()??response;
    try{
      if(operation!=='initialize'&&!initProof.verify(authenticated,req))
        return result(409,'USER_CHAT_INITIALIZATION_REQUIRED');
      const store=storeAccess(operation==='initialize');
      if(!store)return result(503,'CONVERSATION_STORAGE_UNAVAILABLE');
      if(operation==='initialize'){
        const revoked=checkCurrent();if(revoked)return revoked;
        store.reconcileOwn(p);
        return currentReceipt(result(200,'USER_CHAT_INITIALIZED',{initTag:initProof.issue(authenticated),answerReady:false}));
      }
      if(operation==='personal'){
        const revoked=checkCurrent();if(revoked)return revoked;
        return currentReceipt(require('./personal-command').respond({store,p,body,personalDraft,result}));
      }
      if(lookup){
        const found=store.lookupOwnRequest(p,lookup[1],lookup[2]);
        return currentReceipt(result(200,'USER_CHAT_LOOKUP',found.state==='UNKNOWN'?{state:'UNKNOWN'}:{
          state:found.state,conversationId:found.conversationId,turnId:found.turnId,source:found.source,failureCode:found.failureCode,
          ...(found.state==='COMPLETED'?{answer:found.answer}:{}),
          ...(found.failureCode==='LOCAL_MODEL_NOT_READY'?{message:'الموديل المحلي مش جاهز.'}:{})
        }));
      }
      if(operation==='ticket'){
        const issued=body.kind==='create'?store.issueCreate(p):store.issueAppend(p,body.conversationId);
        return currentReceipt(result(200,'USER_CHAT_TICKET',{conversationId:issued.conversationId,requestId:issued.requestId,ticket:issued.ticket}));
      }
      if(operation==='cancel'){
        const cancelled=store.cancelTicket(p,body.kind,body.ticket);
        return currentReceipt(result(200,'USER_CHAT_TICKET_CANCELLED',{conversationId:cancelled.conversationId,requestId:cancelled.requestId}));
      }
      const saved=coordinatorFor(store).submit(p,body,lease);
      const completed=saved.state==='COMPLETED'&&saved.failureCode===null&&
        typeof saved.answer==='string'&&saved.answer.trim()&&saved.answer.isWellFormed()&&saved.answer.length<=ANSWER_LIMIT;
      const notReady=saved.state==='FAILED'&&saved.failureCode==='LOCAL_MODEL_NOT_READY'&&!Object.hasOwn(saved,'answer');
      if((!completed&&!notReady)||saved.source!=='LOCAL'||saved.reserved!==false||
         !validId(saved.conversationId)||!validId(saved.requestId)||!validId(saved.turnId))
        return result(503,'ANSWER_RECEIPT_UNKNOWN',{state:'INDETERMINATE'});
      // Only return text after a durable terminal receipt. No inferred answer
      // or model readiness is fabricated by the deterministic path.
      return currentReceipt(result(200,completed?'ANSWER_COMPLETED':'LOCAL_MODEL_NOT_READY',{
        conversationId:saved.conversationId,requestId:saved.requestId,turnId:saved.turnId,
        state:saved.state,source:saved.source,failureCode:saved.failureCode,
        ...(completed?{answer:saved.answer}:{message:'الموديل المحلي مش جاهز.'})}));
    }catch(error){return currentReceipt(failure(error,operation));}
  };
}
module.exports={createUserAnswerTurnRoute};
