'use strict';

const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const AppError=require('../../../core/errors/AppError');
const {assertPersistencePrincipal,createPersistencePrincipal}=require('../../../core/security/persistence-principal');
const {LIMITS,validateAttachmentBatch}=require('../../../core/attachments/intake-contract');
const ensurePrivateStorageDirectory=require('../../filesystem/private-storage-directory');
const {verifyRuntimeMaintenanceLock}=require('../../backup/maintenance-lock');
const {inspectRestorePlatform}=require('../../backup/restore-platform-guard');
const {atomicWrite,boundedRead,syncDirectory,inspect,same,verifyExpected}=require('../conversations/private-json');
const openRoots=new Set();
const MAX_RECORD_BYTES=32*1024;
const SCOPE_MARKER='scope-v1';
const UUID='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const stagedName=new RegExp('^'+UUID+'\\.json(?:\\.tmp\\.'+UUID+')?$');
function fail(code='ATTACHMENT_STORAGE_UNAVAILABLE',status=503){throw new AppError('Attachment intake unavailable.',status,code);}
function invariant(value){if(!value)fail();}
function privateDir(directory){
 const stat=fs.lstatSync(directory,{bigint:true});
 invariant(stat.isDirectory()&&!stat.isSymbolicLink()&&stat.uid===BigInt(process.getuid())&&
 (stat.mode&0o7777n)===0o700n&&fs.realpathSync(directory)===directory);
 return stat;
}
function inside(parent,child){const relative=path.relative(parent,child);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));}
function names(root){
 const dir=fs.opendirSync(root);const found=[];
 try{for(let entry;(entry=dir.readSync())!==null;){invariant(found.length<64);found.push(entry.name);}return found;}
 finally{dir.closeSync();}
}
function openAttachmentStore({repoRoot,maintenanceLock,storageParent,tenantId,ownerId,isActiveSession,now=Date.now}={}){
 let root,registered=false,timer;
 try{
   invariant(process.platform==='linux'&&inspectRestorePlatform().supported);
   invariant(typeof repoRoot==='string'&&path.isAbsolute(repoRoot)&&fs.realpathSync(repoRoot)===repoRoot&&
     typeof storageParent==='string'&&path.isAbsolute(storageParent)&&fs.realpathSync(storageParent)===storageParent&&
     !inside(repoRoot,storageParent)&&!inside(storageParent,repoRoot));
   invariant(typeof isActiveSession==='function'&&typeof now==='function');
   createPersistencePrincipal({tenantId,userId:ownerId,role:'owner',sessionId:'scope-validation'});
   invariant(verifyRuntimeMaintenanceLock(maintenanceLock,repoRoot));
   const parentIdentity=privateDir(storageParent);
   invariant(ensurePrivateStorageDirectory(storageParent,{create:false})===storageParent);
   // Separate private staging directory for the runtime holding this lock.
   root=path.join(storageParent,'attachments-v1-'+crypto.createHash('sha256').update(repoRoot).digest('hex'));
   invariant(!openRoots.has(root));openRoots.add(root);registered=true;
   invariant(ensurePrivateStorageDirectory(root)===root);
   syncDirectory(storageParent);
   const rootIdentity=privateDir(root);
   const verifyDirectories=()=>{
     invariant(verifyRuntimeMaintenanceLock(maintenanceLock,repoRoot));
     invariant(same(parentIdentity,privateDir(storageParent))&&same(rootIdentity,privateDir(root)));
   };
   // A single repo-bound root cannot silently inherit another configured
   // scope. Never create a marker beside existing unexplained staged data.
   verifyDirectories();
   const marker=path.join(root,SCOPE_MARKER);
   const markerValue=crypto.createHash('sha256').update(JSON.stringify([repoRoot,tenantId,ownerId])).digest('hex');
   let markerRecord=boundedRead(marker,64);
   if(!markerRecord){
     invariant(names(root).length===0);
     atomicWrite(marker,markerValue,null,verifyDirectories);
     markerRecord=boundedRead(marker,64,true);
   }
   invariant(markerRecord.raw===markerValue);
   const verify=()=>{
     verifyDirectories();
     verifyExpected(marker,markerRecord.stat);
   };
   // Staged receipts are tied to a runtime lifetime. Restart cleanup may
   // discard only verified entries under the same durable configured scope.
   // A mismatch refuses opening until the original scope is recovered.
   verify();
   const remnants=names(root).filter(name=>name!==SCOPE_MARKER).map(name=>{
     invariant(stagedName.test(name));
     const file=path.join(root,name),stat=inspect(file);
     invariant(stat.size<=BigInt(MAX_RECORD_BYTES));
     return {file,stat};
   });
   for(const {file,stat} of remnants){verify();verifyExpected(file,stat);fs.unlinkSync(file);}
   if(remnants.length)syncDirectory(root);
   const entries=new Map(),tickets=new Set();
   const bindingKey=crypto.randomBytes(32);
   let closed=false,poisoned=false,clearing=false,epoch=0,lastTime=-1;
   function time(){
     const value=now();invariant(Number.isSafeInteger(value)&&value>=lastTime&&value>=0&&value<=Number.MAX_SAFE_INTEGER-LIMITS.ttlMs);
     lastTime=value;return value;
   }
   function protect(operation){
     if(closed||poisoned)fail();
     try{verify();return operation();}
     catch(error){if(error instanceof AppError&&error.code!=='ATTACHMENT_STORAGE_UNAVAILABLE')throw error;poisoned=true;fail();}
   }
   function scope(value){
     let p;try{p=assertPersistencePrincipal(value);}catch(_){fail('ATTACHMENT_NOT_FOUND',404);}
     if(p.role!=='owner'||p.tenantId!==tenantId||p.userId!==ownerId)fail('ATTACHMENT_NOT_FOUND',404);
     if(!isActiveSession(p.sessionId))fail('ATTACHMENT_NOT_FOUND',404);
     return p;
   }
   function verifyEntries(){
     const available=names(root).filter(name=>name!==SCOPE_MARKER);invariant(available.length===entries.size&&available.every(name=>entries.has(name)));
     for(const record of entries.values())verifyExpected(record.file,record.stat);
   }
   function remove(name,record){
     verify();verifyExpected(record.file,record.stat);fs.unlinkSync(record.file);syncDirectory(root);entries.delete(name);
   }
   function pruneInternal(){
     const current=time();verifyEntries();
     for(const [name,record] of entries)if(record.expiresAt<=current||!isActiveSession(record.sessionId))remove(name,record);
   }
   function prune(){return protect(pruneInternal);}
   function begin(principal){
     return protect(()=>{
       const p=scope(principal);pruneInternal();
       if(clearing)fail('ATTACHMENT_CLEAR_IN_PROGRESS',409);
       if(tickets.size>=LIMITS.concurrent)fail('ATTACHMENT_CAPACITY_EXCEEDED',429);
       const ticket={epoch,active:true,used:false};tickets.add(ticket);
       return Object.freeze({
         commit(body){return protect(()=>{
           if(!ticket.active||ticket.used||ticket.epoch!==epoch||clearing||!isActiveSession(p.sessionId))fail('ATTACHMENT_REQUEST_INVALIDATED',409);
           ticket.used=true;pruneInternal();
           const batch=validateAttachmentBatch(body),bytes=batch.reduce((sum,f)=>sum+f.size,0);
           let total=0,count=0;for(const entry of entries.values()){total+=entry.bytes;count+=entry.count;}
           if(total+bytes>LIMITS.ownerBytes||count+batch.length>LIMITS.ownerCount)fail('ATTACHMENT_CAPACITY_EXCEEDED',429);
           const expiresAt=time()+LIMITS.ttlMs;
           const files=batch.map(item=>({id:crypto.randomUUID(),name:item.name,size:item.size,mediaType:item.mediaType,expiresAt:new Date(expiresAt).toISOString(),contentBase64:item.bytes.toString('base64')}));
           const raw=JSON.stringify({version:1,sessionBinding:crypto.createHmac('sha256',bindingKey).update(JSON.stringify([tenantId,ownerId,p.sessionId])).digest('hex'),expiresAt,files});
           invariant(Buffer.byteLength(raw)<=MAX_RECORD_BYTES);
           const name=crypto.randomUUID()+'.json',file=path.join(root,name);
           atomicWrite(file,raw,null,verify);
           const stat=inspect(file);invariant(stat.size===BigInt(Buffer.byteLength(raw)));
           entries.set(name,{file,stat,bytes,count:batch.length,sessionId:p.sessionId,expiresAt});
           return files.map(({id,name,size,mediaType,expiresAt})=>({id,name,size,mediaType,expiresAt}));
         });},
         release(){ticket.active=false;tickets.delete(ticket);}
       });
     });
   }
   function beginClear(principal){
     return protect(()=>{
       scope(principal);
       if(clearing)fail('ATTACHMENT_CLEAR_IN_PROGRESS',409);
       clearing=true;epoch++;verifyEntries();
       for(const [name,record] of entries)remove(name,record);
       let done=false;
       return ()=>{if(!done){done=true;clearing=false;}};
     });
   }
   timer=setInterval(()=>{try{prune();}catch(_){/* poisoned store refuses subsequent writes */}},60_000);
   timer.unref();
   return Object.freeze({begin,beginClear,prune,close(){if(!closed){closed=true;epoch++;clearInterval(timer);openRoots.delete(root);}}});
 }catch(_){
   if(timer)clearInterval(timer);
   if(registered)openRoots.delete(root);
   fail();
 }
}
module.exports={openAttachmentStore};
