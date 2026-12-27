'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {acquireMaintenanceLock}=require('../../../../src/infrastructure/backup/maintenance-lock');
const {createPersistencePrincipal}=require('../../../../src/core/security/persistence-principal');
const {openAttachmentStore}=require('../../../../src/infrastructure/persistence/attachments/staged-store');
const {atomicWrite,same}=require('../../../../src/infrastructure/persistence/conversations/private-json');
const payload=(length=3)=>({files:[{name:'note.txt',contentBase64:Buffer.alloc(length,0x61).toString('base64')}]});
const principal=(sessionId='s1',tenantId='tenant')=>createPersistencePrincipal({tenantId,role:'owner',userId:'owner',sessionId});
function readPrivateFixture(file,maxBytes){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const before=fs.fstatSync(fd,{bigint:true});
  assert.equal(before.isFile(),true);
  assert.equal(before.nlink,1n);
  assert.equal(before.uid,BigInt(process.getuid()));
  assert.equal(before.mode&0o7777n,0o600n);
  assert.ok(before.size<=BigInt(maxBytes));
  const bytes=fs.readFileSync(fd);
  const after=fs.fstatSync(fd,{bigint:true});
  assert.equal(after.dev,before.dev);
  assert.equal(after.ino,before.ino);
  assert.equal(after.nlink,before.nlink);
  assert.equal(after.size,before.size);
  assert.equal(after.mtimeNs,before.mtimeNs);
  assert.equal(after.ctimeNs,before.ctimeNs);
  assert.equal(BigInt(bytes.length),before.size);
  return bytes;
 }finally{fs.closeSync(fd);}
}
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-staged-intake-'));
 const repoRoot=path.join(root,'repo'),storageParent=path.join(root,'private');
 fs.mkdirSync(repoRoot,{mode:0o700});fs.mkdirSync(storageParent,{mode:0o700});
 const maintenanceLock=acquireMaintenanceLock({repoRoot,kind:'runtime'});
 let time=100000; const live=new Set(['s1','s2']);
 const opts={repoRoot,maintenanceLock,storageParent,tenantId:'tenant',ownerId:'owner',now:()=>time,isActiveSession:id=>live.has(id)};
 const store=openAttachmentStore(opts);
 t.after(()=>{try{store.close();}finally{maintenanceLock.release();fs.rmSync(root,{recursive:true,force:true});}});
 const directory=()=>path.join(storageParent,fs.readdirSync(storageParent)[0]);
 const records=()=>fs.readdirSync(directory()).filter(name=>name!=='scope-v1');
 return {store,opts,directory,records,live,advance:ms=>time+=ms};
}
test('admission binds scope, ticket lifetime and atomic staged receipt',t=>{
 const {store,records,directory}=fixture(t);
 assert.throws(()=>store.begin(principal('s1','foreign')),{code:'ATTACHMENT_NOT_FOUND'});
 const ticket=store.begin(principal());
 const result=ticket.commit(payload());
 assert.deepEqual(Object.keys(result[0]).sort(),['expiresAt','id','mediaType','name','size']);
 assert.equal(result[0].size,3);
 assert.equal(records().length,1);
 assert.match(records()[0],/^[a-f0-9-]+\.json$/);
 const file=path.join(directory(),records()[0]);
 const staged=readPrivateFixture(file,32*1024);
 assert.equal(staged.includes(Buffer.from('s1')),false);
 assert.throws(()=>ticket.commit(payload()),{code:'ATTACHMENT_REQUEST_INVALIDATED'});
 ticket.release();
});
test('concurrency and cumulative quota; failed batches consume no committed storage',t=>{
 const {store,records}=fixture(t);
 let a=store.begin(principal()),b=store.begin(principal('s2'));
 assert.throws(()=>store.begin(principal()),{code:'ATTACHMENT_CAPACITY_EXCEEDED'});
 a.release();b.release();
 const bad=store.begin(principal());assert.throws(()=>bad.commit({files:[]}),{code:'ATTACHMENT_COUNT_INVALID'});bad.release();assert.equal(records().length,0);
 for(let i=0;i<4;i++){const ticket=store.begin(principal());try{ticket.commit(payload(12288));}finally{ticket.release();}}
 const t5=store.begin(principal());assert.throws(()=>t5.commit(payload(1)),{code:'ATTACHMENT_CAPACITY_EXCEEDED'});t5.release();assert.equal(records().length,4);
});
test('clear fences late uploads; session revoke and expiry clean only staged data',t=>{
 const {store,records,advance,live}=fixture(t);
 const a=store.begin(principal());a.commit(payload());a.release();
 const late=store.begin(principal('s2'));
 const finish=store.beginClear(principal());
 assert.equal(records().length,0);
 assert.throws(()=>late.commit(payload()),{code:'ATTACHMENT_REQUEST_INVALIDATED'});
 assert.throws(()=>store.begin(principal()),{code:'ATTACHMENT_CLEAR_IN_PROGRESS'});
 finish();late.release();
 const fresh=store.begin(principal());fresh.commit(payload());fresh.release();
 const expired=store.begin(principal('s2'));expired.commit(payload());expired.release();
 live.delete('s1');store.prune();assert.equal(records().length,1);
 advance(24*60*60*1000);store.prune();assert.equal(records().length,0);
});
test('startup removes verified staged remnants and lost lock fails closed',t=>{
 const {store,opts,records}=fixture(t);
 const a=store.begin(principal());a.commit(payload());a.release();store.close();
 const reopened=openAttachmentStore(opts);t.after(()=>reopened.close());assert.equal(records().length,0);
 opts.maintenanceLock.release();assert.throws(()=>reopened.begin(principal()),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
});
test('quota counts raw files independently of bytes',t=>{
 const {store,records}=fixture(t);
 for(let i=0;i<4;i++){
  const a=store.begin(principal());
  try{a.commit({files:Array.from({length:5},(_,j)=>({name:i+'-'+j+'.txt',contentBase64:'eA=='}))});}
  finally{a.release();}
 }
 const extra=store.begin(principal());try{assert.throws(()=>extra.commit(payload(1)),{code:'ATTACHMENT_CAPACITY_EXCEEDED'});}finally{extra.release();}
 assert.equal(records().length,4);
});
test('tampered or multiply-linked stage is not removed or treated as a clean store',t=>{
 const {store,opts,directory,records}=fixture(t);
 const a=store.begin(principal());a.commit(payload());a.release();
 const file=path.join(directory(),records()[0]), link=path.join(opts.storageParent,'not-a-stage');
 fs.linkSync(file,link);
 assert.throws(()=>store.beginClear(principal()),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.equal(fs.existsSync(file),true);assert.equal(fs.existsSync(link),true);
 store.close();
 assert.throws(()=>openAttachmentStore(opts),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.equal(fs.existsSync(file),true);
});
test('an interrupted atomic write cannot leave a partial committed batch or remove previously accepted bytes',t=>{
 const {store,directory,records}=fixture(t);
 const accepted=store.begin(principal());accepted.commit(payload());accepted.release();
 const original=path.join(directory(),records()[0]);const bytes=fs.readFileSync(original);
 const ticket=store.begin(principal());
 const write=fs.writeFileSync;
 fs.writeFileSync=function(target,...args){
  if(typeof target==='number'&&fs.readlinkSync('/proc/self/fd/'+target).startsWith(directory()+path.sep)&&fs.readlinkSync('/proc/self/fd/'+target).includes('.tmp.')){
    write.call(fs,target,'partial',...args.slice(1));throw new Error('synthetic partial write');
  }
  return write.call(fs,target,...args);
 };
 try{assert.throws(()=>ticket.commit(payload()),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});}
 finally{fs.writeFileSync=write;ticket.release();}
 assert.deepEqual(records(),[path.basename(original)]);assert.deepEqual(fs.readFileSync(original),bytes);
 assert.throws(()=>store.begin(principal()),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
});
test('startup refuses a symlinked staging entry without touching its target',t=>{
 const {store,opts,directory}=fixture(t);
 const target=path.join(opts.storageParent,'untouched.txt');fs.writeFileSync(target,'sentinel',{mode:0o600});
 const trap=path.join(directory(),'a1234567-abcd-4aaa-8bbb-aaaaaaaaaaaa.json');
 fs.symlinkSync(target,trap);
 assert.throws(()=>store.begin(principal()),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.equal(fs.readFileSync(target,'utf8'),'sentinel');
 store.close();
 assert.throws(()=>openAttachmentStore(opts),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.equal(fs.readFileSync(target,'utf8'),'sentinel');assert.equal(fs.lstatSync(trap).isSymbolicLink(),true);
});

test('changed configured owner or tenant refuses startup and preserves prior scope byte for byte',t=>{
 const {store,opts,directory,records}=fixture(t);
 const a=store.begin(principal());a.commit(payload());a.release();store.close();
 const snapshot=()=>Object.fromEntries(fs.readdirSync(directory()).sort().map(name=>[name,fs.readFileSync(path.join(directory(),name))]));
 const old=snapshot();
 assert.throws(()=>openAttachmentStore({...opts,ownerId:'other-owner'}),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.deepEqual(snapshot(),old);
 assert.throws(()=>openAttachmentStore({...opts,tenantId:'other-tenant'}),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.deepEqual(snapshot(),old);
 const original=openAttachmentStore(opts);t.after(()=>original.close());
 assert.equal(records().length,0);
});
test('missing or malformed durable scope marker with staged data refuses recovery',t=>{
 const {store,opts,directory,records}=fixture(t);
 const a=store.begin(principal());a.commit(payload());a.release();store.close();
 const record=path.join(directory(),records()[0]),bytes=fs.readFileSync(record);
 const marker=path.join(directory(),'scope-v1');
 fs.unlinkSync(marker);
 assert.throws(()=>openAttachmentStore(opts),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.deepEqual(fs.readFileSync(record),bytes);
 const markerDirectory=directory(),identity=fs.lstatSync(markerDirectory,{bigint:true});
 const verifyDirectory=()=>{
  const current=fs.lstatSync(markerDirectory,{bigint:true});
  assert.equal(current.isDirectory(),true);
  assert.equal(current.uid,BigInt(process.getuid()));
  assert.equal(current.mode&0o7777n,0o700n);
  assert.equal(fs.realpathSync(markerDirectory),markerDirectory);
  assert.equal(same(identity,current),true);
 };
 atomicWrite(marker,'unrecognized',null,verifyDirectory);
 assert.deepEqual(readPrivateFixture(marker,64),Buffer.from('unrecognized'));
 assert.throws(()=>openAttachmentStore(opts),{code:'ATTACHMENT_STORAGE_UNAVAILABLE'});
 assert.deepEqual(fs.readFileSync(record),bytes);
});
