'use strict';

const {types}=require('node:util');
const {INPUT_LIMIT,ANSWER_LIMIT,validId}=require('../../conversations/conversation-aggregate');
const {ANSWER_SYSTEM}=require('../classifier-contract');
const catalog=require('../../model/provider-catalog');
const {prepareRequest}=require('../../model/provider-request-policy');
const OPENAI_URL='https://api.openai.com/v1/chat/completions';
const MAX_MESSAGES=64,MAX_TURNS=4096;
const TERMINAL=new Set(['FAILED','CANCELLED','INDETERMINATE']);
const fail=()=>{throw new Error('REMOTE_PROJECTION_INVALID');};

// Read only own data fields. No client accessors, coercion or proxy traps.
function field(object,name){
  if(!object||typeof object!=='object'||types.isProxy(object))fail();
  const d=Object.getOwnPropertyDescriptor(object,name);
  if(!d||!Object.hasOwn(d,'value'))fail();
  return d.value;
}

function inputRequest(value){
  if(!value||typeof value!=='object'||types.isProxy(value)||
     ![Object.prototype,null].includes(Object.getPrototypeOf(value))||
     Reflect.ownKeys(value).length!==3)fail();
  const conversationId=field(value,'conversationId'),turnId=field(value,'turnId'),input=field(value,'input');
  if(!validId(conversationId)||!validId(turnId)||!text(input,INPUT_LIMIT)||!input.trim())fail();
  return Object.freeze({conversationId,turnId,input});
}
function text(value,limit){
  return typeof value==='string'&&value.isWellFormed()&&value.length<=limit;
}
function message(role,content){return Object.freeze({role,content});}

// The only history authority is the injected, trusted scoped readOwn method.
// It is not a caller-supplied array of provider messages. No writes occur here.
function project(readOwn,principal,binding,request){
  if(binding.providerId!=='openai'||binding.endpoint!=='https://api.openai.com/v1')fail();
  const checked=inputRequest(request),c=readOwn(principal,checked.conversationId);
  if(field(c,'id')!==checked.conversationId)fail();
  const turns=field(c,'turns');
  if(!Array.isArray(turns)||types.isProxy(turns)||turns.length<1)fail();
  const current=field(turns,String(turns.length-1));
  if(field(current,'id')!==checked.turnId||field(current,'state')!=='PENDING'||
     field(current,'input')!==checked.input||field(current,'answer')!==null)fail();
  const messages=[message('system',ANSWER_SYSTEM)];
  if(binding.contextScope==='COMPLETED_HISTORY'){
    if(turns.length>MAX_TURNS)fail();
    for(let i=0;i<turns.length-1;i++){
      const turn=field(turns,String(i)),state=field(turn,'state');
      if(TERMINAL.has(state))continue;
      if(state!=='COMPLETED'||messages.length+3>MAX_MESSAGES)fail();
      const input=field(turn,'input'),answer=field(turn,'answer');
      if(!text(input,INPUT_LIMIT)||!input.length||!text(answer,ANSWER_LIMIT))fail();
      messages.push(message('user',input),message('assistant',answer));
    }
  }
  messages.push(message('user',checked.input));
  Object.freeze(messages);
  const prepared=prepareRequest(catalog.get('openai'),{model:binding.model,messages});
  if(prepared.url!==OPENAI_URL)fail();
  return Object.freeze({request:checked,messages,url:OPENAI_URL,serialized:prepared.serialized});
}

function sameProjection(a,b){
  return a.request.conversationId===b.request.conversationId&&a.request.turnId===b.request.turnId&&
    a.request.input===b.request.input&&a.serialized===b.serialized;
}

module.exports={project,sameProjection,field};
