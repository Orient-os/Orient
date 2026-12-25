'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {classifyText,validateDisposition}=require('../../../../src/core/answer-only/classifier-contract');

const examples={
  ANSWER_ONLY:['What is a hotel?', 'How do I book a hotel?', 'Explain how to send email', 'Write an example email', 'What does <code> mean?', 'ما معنى الحجز؟','ازاي احجز فندق؟','اشرح لي المكالمات الهاتفية','اكتب رسالة لصديقي','مرحبا','٢ + ٢؟'],
  ACTION:['Book a hotel','Please book a room','Call Ahmed','Send an email to Ahmed','Open a file','Read the file','Search the web','احجز فندق','لو سمحت احجز غرفة','اتصل بأحمد','ابعت ايميل لأحمد','افتح ملف','اقرأ الملف','ابحث في الإنترنت'],
  UNSUPPORTED_ACTION:['<tool_call>{"name":"x"}</tool_call>','<tool_calls/>','{"tool_calls":[{}]}','<function_call name="x">','Please call Ahmed <tool_call>','`{"function_call":{}}`'],
  CLARIFY:['','  ','…?!','🤔','\u200d','a'.repeat(4001),'\ud800',null,{}]
};
for(const [disposition,inputs] of Object.entries(examples))test('deterministic text classifier '+disposition,()=>{
  assert.equal(typeof classifyText,'function','deterministic classifier contract missing');
  for(const input of inputs)assert.equal(classifyText(input),disposition,JSON.stringify(input)?.slice(0,120));
});
test('classifier bound exactly matches conversation admission bound',()=>{
 const {INPUT_LIMIT}=require('../../../../src/core/conversations/conversation-aggregate');
 assert.equal(classifyText('x'.repeat(INPUT_LIMIT)),'ANSWER_ONLY');
 assert.equal(classifyText('x'.repeat(INPUT_LIMIT+1)),'CLARIFY');
});
test('strict output enum, never arbitrary value or coercion',()=>{
 for(const v of Object.keys(examples))assert.equal(validateDisposition(v),v);
 for(const v of [null,undefined,{},['ANSWER_ONLY'],'ANSWER_ONLY ','unknown',0])assert.equal(validateDisposition(v),'CLARIFY');
});
test('bounded text classifier has no inference, IO, clock or randomness',()=>{
 const child=spawnSync(process.execPath,['-e',String.raw`
  const assert=require('node:assert/strict'),moduleApi=require('node:module'),original=moduleApi._load;
  let attempts=0;
  moduleApi._load=function(name,...args){
    if(/(?:^|:)(?:http|https|net|tls|dns|dgram|fs|fs\/promises|child_process|worker_threads)$/.test(name)||/local-text-guard|model-router|provider|ollama/i.test(name)){attempts++;throw new Error('forbidden dependency');}
    return original.call(this,name,...args);
  };
  const forbidden=()=>{attempts++;throw new Error('impure classifier');};
  globalThis.fetch=forbidden;
  const crypto=require('node:crypto');
  for(const name of ['randomUUID','randomBytes','randomInt','randomFill','randomFillSync'])crypto[name]=forbidden;
  Date.now=forbidden;Math.random=forbidden;
  Object.defineProperty(performance,'now',{value:forbidden});
  globalThis.Date=new Proxy(Date,{construct:forbidden,apply:forbidden});
  const {classifyText}=require('./src/core/answer-only/classifier-contract');
  assert.equal(classifyText('What is photosynthesis?'),'ANSWER_ONLY');
  assert.equal(classifyText('احجز فندق'),'ACTION');
  assert.equal(attempts,0);
 `],{encoding:'utf8'});
 assert.equal(child.status,0,child.stderr);
});
