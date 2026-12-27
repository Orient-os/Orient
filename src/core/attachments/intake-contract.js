'use strict';
const AppError = require('../errors/AppError');

const LIMITS=Object.freeze({count:5,rawBytes:12*1024,wireBytes:24*1024,nameBytes:120,ownerCount:20,ownerBytes:48*1024,concurrent:2,ttlMs:24*60*60*1000});
const extensions=new Set(['txt','md','json','csv','log','js','ts','tsx','jsx','html','css','xml','yaml','yml','toml','py','kt','sh','sql','diff','patch']);
function fail(code,status=400){throw new AppError('Attachment request rejected.',status,code);}
function shape(value,keys){
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&
    Reflect.ownKeys(value).length===keys.length&&keys.every(key=>Object.getOwnPropertyDescriptor(value,key)?.enumerable&&Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value'));
}
function validateAttachmentBatch(body){
  if(!shape(body,['files'])||!Array.isArray(body.files))fail('ATTACHMENT_INVALID_REQUEST');
  if(!body.files.length||body.files.length>LIMITS.count)fail('ATTACHMENT_COUNT_INVALID',413);
  let total=0;
  return body.files.map(file=>{
    if(!shape(file,['name','contentBase64']))fail('ATTACHMENT_INVALID_REQUEST');
    const {name,contentBase64}=file;
    if(typeof name!=='string'||!name||name!==name.trim()||Buffer.byteLength(name)>LIMITS.nameBytes||
      /[\\/:\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name)||
      name==='.'||name==='..'||name.endsWith('.')||Buffer.from(name,'utf8').toString('utf8')!==name)fail('ATTACHMENT_INVALID_NAME');
    const extension=name.slice(name.lastIndexOf('.')+1).toLowerCase();
    if(!name.includes('.')||!extensions.has(extension))fail('ATTACHMENT_UNSUPPORTED_TYPE',415);
    if(typeof contentBase64!=='string'||!contentBase64.length)fail('ATTACHMENT_INVALID_ENCODING');
    if(contentBase64.length>4*Math.ceil(LIMITS.rawBytes/3))fail('ATTACHMENT_TOO_LARGE',413);
    const bytes=Buffer.from(contentBase64,'base64');
    if(bytes.toString('base64')!==contentBase64)fail('ATTACHMENT_INVALID_ENCODING');
    if(!bytes.length)fail('ATTACHMENT_INVALID_ENCODING');
    if(bytes.length>LIMITS.rawBytes)fail('ATTACHMENT_TOO_LARGE',413);
    total+=bytes.length;
    if(total>LIMITS.rawBytes)fail('ATTACHMENT_TOTAL_TOO_LARGE',413);
    let decoded;
    try{decoded=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
    catch(_){fail('ATTACHMENT_UNSUPPORTED_TYPE',415);}
    if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(decoded)||
      /^\ufeff?\s*%PDF-/u.test(decoded)||/^(?:GIF8[79]a|ID3|RIFF[\s\S]{4}(?:WAVE|WEBP|AVI ))/u.test(decoded))fail('ATTACHMENT_UNSUPPORTED_TYPE',415);
    return {name,bytes,size:bytes.length,mediaType:'text/plain'};
  });
}

module.exports={LIMITS,validateAttachmentBatch};
