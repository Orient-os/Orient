const { sendJson } = require('../request-context');

function redirectAssistant(ctx, req, res, requestUrl) {
  const { validateLocalRuntimeRequest } = ctx;
  if (!validateLocalRuntimeRequest(req).ok) {
    sendJson(res, 403, { code: 'USER_ORIGIN_REJECTED' });
    return;
  }
  res.writeHead(302, { Location: '/assistant', 'Cache-Control': 'no-store' });
  res.end();
  return;
}

function serveAssistant(ctx, req, res, requestUrl) {
  require('../personal/serve')(req, res);
  return;
}

async function handleChat(ctx, req, res, requestUrl) {
  const { answerRoutes, userChatLifecycle } = ctx;
  if(!answerRoutes){
    sendJson(res,404,{code:'USER_CHAT_UNAVAILABLE'});return;
  }
  if(requestUrl.pathname==='/api/v1/user/chat/session'){
    if(req.method!=='GET'){
      sendJson(res,405,{code:'METHOD_NOT_ALLOWED'},{Allow:'GET'});return;
    }
    const result=answerRoutes.session(req);
    ctx.authenticationOutcome=result.authenticationOutcome;
    sendJson(res,result.status,result.ok?result.payload:{code:result.code});return;
  }
  const controller=new AbortController();
  const context={signal:controller.signal,transport:{req,res},lease:null,check:null};
  const disconnected=()=>{if(!res.writableFinished)controller.abort();};
  const aborted=()=>controller.abort();
  res.once('close',disconnected);req.once('aborted',aborted);req.once('error',aborted);
  if(res.destroyed||req.aborted)controller.abort();
  try{
    let result=answerRoutes.turn?await answerRoutes.turn(req,requestUrl.pathname,context):null;
    // The handler's own response check precedes an await boundary.
    // Recheck the exact session/lease in this continuation, then send
    // synchronously. A disconnected response must not receive text.
    if(controller.signal.aborted||res.destroyed)return;
    if(context.check)result=context.check()??result;
    if(!result){sendJson(res,404,{code:'USER_CHAT_UNAVAILABLE'});return;}
    ctx.authenticationOutcome=result.authenticationOutcome;
    sendJson(res,result.status,result.payload??{code:result.code},{
      ...(result.close?{Connection:'close'}:{}),...(result.allow?{Allow:result.allow}:{}),
      ...(result.retryAfter?{'Retry-After':String(result.retryAfter)}:{})});
    return;
  }finally{
    res.removeListener('close',disconnected);req.removeListener('aborted',aborted);req.removeListener('error',aborted);
    if(context.lease)userChatLifecycle?.release(context.lease);
  }
}

module.exports = { redirectAssistant, serveAssistant, handleChat };
