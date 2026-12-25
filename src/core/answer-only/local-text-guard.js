'use strict';

const http = require('node:http');
const { FORMAT } = require('./classifier-contract');
const {isChatLeaseCurrent}=require('./user-chat-lifecycle');
const issuedGuards = new WeakSet();
const MAX_BODY_BYTES = 512 * 1024;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const error = code => Object.assign(new Error(code),{code});
const unavailable = () => error('ANSWER_UNAVAILABLE');
const failed = () => error('ANSWER_FAILED');
const stopped = () => error('ANSWER_PROVIDER_STOP_UNKNOWN');

function assertSignal(signal) {
  if (!(signal instanceof AbortSignal) || signal.aborted) throw unavailable();
}
function exactMessages(messages) {
  if (!Array.isArray(messages) || messages.length===0 || messages.length>257) throw unavailable();
  return messages.map(message=>{
    if (!message || Object.keys(message).length!==2 || !Object.hasOwn(message,'role') ||
        !['system','user','assistant'].includes(message.role) || typeof message.content!=='string' ||
        !message.content.isWellFormed() || !message.content.trim() || message.content.length>12000) throw unavailable();
    return {role:message.role,content:message.content};
  });
}
// Internal transport for a later controlled local-daemon experiment. It never
// accepts a caller URL, follows redirects, honors proxies or invokes /api/pull.
function createLoopbackTransport({port=11434}={}) {
  if(!Number.isInteger(port)||port<1||port>65535) throw unavailable();
  function request(method,path,body,signal) {
    assertSignal(signal);
    return new Promise((resolve,reject)=>{
      let dispatched=false, settled=false, req;
      const finish=(err,value)=>{
        if(settled)return;
        settled=true;signal.removeEventListener('abort',abort);
        if(err)reject(err);else resolve(value);
      };
      // A cancelled dispatched chat has no daemon termination receipt. It is
      // unsafe to silently recycle its slot; a controlled restart is required.
      const failure=()=>method==='POST'&&dispatched?stopped():unavailable();
      const abort=()=>{finish(failure());req?.destroy();};
      const raw=body===undefined?null:JSON.stringify(body);
      req=http.request({protocol:'http:',hostname:'127.0.0.1',family:4,port,
        path,method,agent:false,headers:raw===null?{accept:'application/json'}:{
          accept:'application/json','content-type':'application/json','content-length':Buffer.byteLength(raw)
        }},res=>{
        if(res.statusCode!==200||!/^application\/json(?:;|$)/i.test(res.headers['content-type']||'')){
          finish(failure());res.destroy();return;
        }
        const chunks=[];let size=0;
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>MAX_BODY_BYTES){finish(failure());res.destroy();return;}
          chunks.push(chunk);
        });
        res.on('aborted',()=>finish(failure()));
        res.on('error',()=>finish(failure()));
        res.on('end',()=>{
          try {
            const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
            finish(null,value);
          } catch { finish(failure()); }
        });
      });
      req.on('error',()=>finish(failure()));
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted){abort();return;}
      dispatched=true;req.end(raw===null?undefined:raw);
    });
  }
  return Object.freeze({
    tags:signal=>request('GET','/api/tags',undefined,signal),
    chat:(body,signal)=>request('POST','/api/chat',body,signal)
  });
}
// verifyIsolation and transport are trusted composition dependencies, never
// client input. This slice has NO production composition or isolation issuer.
// A bool from an untrusted caller is not an attestation; user activation
// requires a future reviewed OS-enforced isolation and daemon lifecycle gate.
function createLocalTextGuard({model,digest,contextTokens,verifyIsolation,port=11434,transport=createLoopbackTransport({port})}={}) {
  if(typeof model!=='string'||!MODEL.test(model)||/(?:^|[-:/])cloud(?:$|[-:/])/i.test(model)||
     typeof digest!=='string'||!DIGEST.test(digest)||!Number.isInteger(contextTokens)||
     contextTokens<4096||contextTokens>131072||typeof verifyIsolation!=='function'||
     !transport||typeof transport.tags!=='function'||typeof transport.chat!=='function') throw unavailable();
  const tags=transport.tags.bind(transport), chat=transport.chat.bind(transport);
  function isolation(signal,lease) {
    assertSignal(signal);
    if(lease!==null&&!isChatLeaseCurrent(lease))throw unavailable();
    try {if(verifyIsolation()!==true)throw unavailable();}
    catch {throw unavailable();}
    // The trusted isolation check itself may synchronously revoke authority.
    assertSignal(signal);
    if(lease!==null&&!isChatLeaseCurrent(lease))throw unavailable();
  }
  async function verify(signal,lease=null) {
    isolation(signal,lease);
    let value;
    try {value=await tags(signal);}catch{throw unavailable();}
    isolation(signal,lease);
    const models=value?.models;
    if(!Array.isArray(models)||models.length>4096)throw unavailable();
    const matches=models.filter(x=>x?.name===model||x?.model===model);
    if(matches.length!==1||matches[0].name!==model||matches[0].model!==model||matches[0].digest!==digest)throw unavailable();
  }
  async function complete(phase,messages,signal,lease=null) {
    if(phase!=='classify'&&phase!=='answer')throw unavailable();
    const input=exactMessages(messages),predict=phase==='classify'?64:2048;
    // Conservative byte budget plus template overhead. Effective tokenizer
    // and context capacity still need verified model-specific acceptance;
    // never truncate supplied history to fit.
    if(Buffer.byteLength(JSON.stringify(input),'utf8')+256+64*input.length+predict>contextTokens)throw unavailable();
    await verify(signal,lease);isolation(signal,lease);
    const body={model,messages:input,stream:false,options:{num_ctx:contextTokens,num_predict:predict}};
    if(phase==='classify')body.format=FORMAT;
    let response;
    try {response=await chat(body,signal);}
    catch(e){if(e?.code==='ANSWER_PROVIDER_STOP_UNKNOWN')throw stopped();throw failed();}
    // Do not use provider-side text or causes in diagnostics.
    if(response?.done!==true)throw stopped();
    if(signal.aborted)throw failed();
    const msg=response.message;
    if(response.model!==model||response.done_reason!=='stop'||Object.hasOwn(response,'tool_calls')||
       msg?.role!=='assistant'||(Object.hasOwn(msg,'tool_calls')&&(!Array.isArray(msg.tool_calls)||msg.tool_calls.length!==0))||
       typeof msg.content!=='string'||!msg.content.isWellFormed()||!msg.content.trim()||
       msg.content.length>12000||/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(msg.content))throw failed();
    return msg.content;
  }
  const guard=Object.freeze({verify,complete});
  issuedGuards.add(guard);
  return guard;
}
function assertLocalTextGuard(guard) {
  if(!issuedGuards.has(guard))throw unavailable();
  return guard;
}
module.exports={createLocalTextGuard,assertLocalTextGuard};
