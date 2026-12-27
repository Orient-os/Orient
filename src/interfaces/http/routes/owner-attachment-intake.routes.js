'use strict';
const AppError=require('../../../core/errors/AppError');
const {LIMITS}=require('../../../core/attachments/intake-contract');
const CODES=new Map([
 ['ATTACHMENT_COUNT_INVALID',413],['ATTACHMENT_TOO_LARGE',413],['ATTACHMENT_TOTAL_TOO_LARGE',413],['ATTACHMENT_REQUEST_TOO_LARGE',413],
 ['ATTACHMENT_UNSUPPORTED_TYPE',415],['ATTACHMENT_INVALID_NAME',400],['ATTACHMENT_INVALID_ENCODING',400],['ATTACHMENT_INVALID_REQUEST',400],
 ['ATTACHMENT_CAPACITY_EXCEEDED',429],['ATTACHMENT_STORAGE_UNAVAILABLE',503],['ATTACHMENT_NOT_FOUND',404],
 ['ATTACHMENT_REQUEST_INVALIDATED',409],['ATTACHMENT_CLEAR_IN_PROGRESS',409],['ATTACHMENT_REQUEST_TIMEOUT',408]
]);
function reject(code){return new AppError('Attachment request rejected.',CODES.get(code),code);}
function readBoundedAttachmentBody(req){
 const declared=req.headers['content-length'];
 if(declared!==undefined){
   if(typeof declared!=='string'||!/^\d+$/.test(declared))throw reject('ATTACHMENT_INVALID_REQUEST');
   if(!Number.isSafeInteger(Number(declared))||Number(declared)>LIMITS.wireBytes)throw reject('ATTACHMENT_REQUEST_TOO_LARGE');
 }
 return new Promise((resolve,rejectPromise)=>{
   const buffer=Buffer.alloc(LIMITS.wireBytes);
   let used=0,settled=false;
   function cleanup(){clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('error',aborted);req.off('aborted',aborted);req.off('close',aborted);}
   function finish(error,value){
     if(settled)return;settled=true;cleanup();
     if(error){req.pause();req.once('error',()=>{});rejectPromise(error);}else resolve(value);
   }
   function data(chunk){
     if(!Buffer.isBuffer(chunk)){finish(reject('ATTACHMENT_INVALID_ENCODING'));return;}
     if(used+chunk.length>buffer.length){finish(reject('ATTACHMENT_REQUEST_TOO_LARGE'));return;}
     chunk.copy(buffer,used);used+=chunk.length;
   }
   function end(){
     if(declared!==undefined&&used!==Number(declared)){finish(reject('ATTACHMENT_INVALID_REQUEST'));return;}
     let value;
     try{value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer.subarray(0,used));}
     catch(_){finish(reject('ATTACHMENT_INVALID_ENCODING'));return;}
     try{finish(null,JSON.parse(value));}catch(_){finish(reject('ATTACHMENT_INVALID_REQUEST'));}
   }
   function aborted(){finish(reject('ATTACHMENT_REQUEST_INVALIDATED'));}
   const timer=setTimeout(()=>finish(reject('ATTACHMENT_REQUEST_TIMEOUT')),5000);
   timer.unref();
   req.on('data',data);req.on('end',end);req.on('error',aborted);req.on('aborted',aborted);req.on('close',aborted);
   if(req.destroyed||req.aborted)aborted();
 });
}
async function handleOwnerAttachmentIntake(req,res,{store,principal,sendJson}){
 let ticket;
 try{
   if(!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(String(req.headers['content-type']||'').trim())||
     (req.headers['content-encoding']!==undefined&&req.headers['content-encoding']!=='identity'))throw reject('ATTACHMENT_UNSUPPORTED_TYPE');
   ticket=store.begin(principal);
   const body=await readBoundedAttachmentBody(req);
   const attachments=ticket.commit(body);
   sendJson(res,201,{ok:true,attachments});
 }catch(error){
   if(res.destroyed||res.headersSent)return;
   req.pause();
   const code=error instanceof AppError&&CODES.has(error.code)?error.code:'ATTACHMENT_STORAGE_UNAVAILABLE';
   sendJson(res,CODES.get(code),{ok:false,code,message:'Attachment request rejected.'});
 }finally{ticket?.release();}
}
module.exports={handleOwnerAttachmentIntake};
