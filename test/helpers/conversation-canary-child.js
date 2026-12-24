'use strict';
// Isolated synthetic test process; never load this in the runtime.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {createPersistencePrincipal}=require('../../src/core/security/persistence-principal');
const {acquireMaintenanceLock}=require('../../src/infrastructure/backup/maintenance-lock');
const {openConversationStore}=require('../../src/infrastructure/persistence/conversations/conversation-store');
function run(root,engine){
assert.match(fs.readFileSync('/proc/self/limits','utf8'),/^Max core file size\s+0\s+0\s+bytes/m);
process.report.reportOnFatalError=false;process.report.reportOnSignal=false;process.report.reportOnUncaughtException=false;
process.report.directory=path.join(root,'dumps');
assert.equal(process.report.reportOnFatalError,false);assert.equal(process.report.reportOnSignal,false);assert.equal(process.report.reportOnUncaughtException,false);
const nonce=process.env.ORIENT_TEST_CANARY_NONCE;assert.match(nonce,/^[0-9a-f-]{36}$/);delete process.env.ORIENT_TEST_CANARY_NONCE;
const input='CANARY_INPUT_'+nonce,answer='CANARY_ANSWER_'+nonce;
const needles=[input,answer,...[input,answer].flatMap(x=>[Buffer.from(x).toString('base64'),Buffer.from(x).toString('base64url'),Buffer.from(x).toString('hex'),createHash('sha256').update(x).digest('hex')])];
function noContent(value){const bytes=Buffer.isBuffer(value)?value:Buffer.from(String(value));for(const n of needles)assert.ok(!bytes.includes(n),'canary outside approved payload');}
const repo=path.join(root,'repo'),privateRoot=path.join(repo,'data','agent','conversations-v2');
const allowed=new Set(),native=new Set();
const within=(p,base)=>p===base||p.startsWith(base+path.sep);
function destination(value,bytes){
 if(typeof value==='number'){if(value<3){if(bytes!==undefined)noContent(bytes);return;}value=fs.readlinkSync('/proc/self/fd/'+value);}
 if(typeof value!=='string')throw Error('unknown writable destination');
 const file=path.resolve(value);allowed.add(file);
 if(within(file,privateRoot))return;
 // The only other runtime mutations are the existing maintenance lock and mkdir.
 assert.ok(file===repo||file===path.join(repo,'data')||file===path.join(repo,'data','agent')||
  file===path.join(repo,'data','agent','.orient-maintenance.lock')||
  within(file,path.join(repo,'data','agent','.orient-maintenance.lock')),'unexpected writable destination: '+file);
 if(bytes!==undefined)noContent(bytes);
}
const originals={};
function hook(name,check){const orig=fs[name];originals[name]=orig;fs[name]=function(...args){check(...args);return orig.apply(this,args);};}
hook('openSync',(file,flags)=>{if(typeof flags==='string'?/[wa+]/.test(flags):(flags&(fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_APPEND))!==0)destination(file);});
for(const name of ['writeFileSync','appendFileSync','writeSync'])hook(name,(file,bytes)=>destination(file,bytes));
for(const name of ['mkdirSync','unlinkSync','rmSync','rmdirSync','truncateSync','chmodSync','chownSync'])hook(name,file=>destination(file));
hook('renameSync',(a,b)=>{destination(a);destination(b);});
function auditDescriptors(){
 for(const name of fs.readdirSync('/proc/self/fd')){
  if(Number(name)<3)continue;
  try{
   const target=fs.readlinkSync('/proc/self/fd/'+name);
   const info=fs.readFileSync('/proc/self/fdinfo/'+name,'utf8'),match=/^flags:\s+([0-7]+)/m.exec(info);
   if(match&&(Number.parseInt(match[1],8)&3)!==0&&target.startsWith('/')&&!target.startsWith('/dev/')){
    destination(target);native.add(target);
   }
  }catch(e){if(e.code!=='ENOENT')throw e;}
 }
}
const a=createPersistencePrincipal({tenantId:'synthetic',userId:'a',role:'user',sessionId:randomUUID()});
const foreign=createPersistencePrincipal({tenantId:'synthetic',userId:'b',role:'user',sessionId:randomUUID()});
const lock=acquireMaintenanceLock({repoRoot:repo});let s;
const completion=(r,extra={})=>({conversationId:r.conversationId,turnId:r.turnId,attemptId:r.attemptId,generation:r.generation,conversationGeneration:r.conversationGeneration,...extra});
const ticketShape=(t,kind)=>{
 const [encoded]=t.ticket.split('.'),body=JSON.parse(Buffer.from(encoded,'base64url').toString());
 assert.deepEqual(Object.keys(body),['kind','conversationId','requestId','generation','conversationGeneration','createEpoch','expires']);
 assert.equal(body.kind,kind);assert.equal(body.requestId,t.requestId);assert.equal(body.conversationId,t.conversationId);
 noContent(t.ticket);noContent(JSON.stringify(body));
};
function safeError(fn,code){assert.throws(fn,e=>{noContent(e.stack);noContent(JSON.stringify(e));return e.code===code;});}
try{
 const open=()=>openConversationStore({repoRoot:repo,engine,maintenanceLock:lock});
 s=open();auditDescriptors();
 let t=s.issueCreate(a);ticketShape(t,'create');const r=s.createAndReserve(a,t.ticket,input);
 noContent(JSON.stringify(r));auditDescriptors();
 safeError(()=>s.createAndReserve(a,t.ticket,input),'CONVERSATION_TICKET_USED');
 safeError(()=>s.commitTurn(foreign,completion(r,{answer})),'CONVERSATION_NOT_FOUND');
 s.commitTurn(a,completion(r,{answer}));auditDescriptors();
 assert.equal(s.exportOwn(a).conversations[0].turns[0].answer,answer);
 t=s.issueAppend(a,r.conversationId);ticketShape(t,'append');const next=s.appendAndReserve(a,t.ticket,input);
 s.failTurn(a,completion(next,{failureCode:'ANSWER_FAILED'}));auditDescriptors();
 const pending=s.appendAndReserve(a,s.issueAppend(a,r.conversationId).ticket,input);
 s.cancelTurn(a,completion(pending));assert.equal(pending.signal.aborted,true);auditDescriptors();
 s.appendAndReserve(a,s.issueAppend(a,r.conversationId).ticket,input);
 s.close();s=open();
 safeError(()=>s.readOwn(a,r.conversationId),'CONVERSATION_RECOVERY_REQUIRED');s.reconcileOwn(a);
 s.deleteOwnHistory(a);assert.equal(s.exportOwn(a).conversations.length,0);auditDescriptors();
 s.close();s=null;
}finally{
 if(s)s.close();lock.release();
 for(const [name,fn] of Object.entries(originals))fs[name]=fn;
}
// Scan all controlled destinations including alternate log, dump, HOME, XDG and TMPDIR.
// Native DB and its protected sidecars may retain physical history; do not claim erase.
function scan(dir){
 for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  const f=path.join(dir,e.name);if(within(f,privateRoot))continue;
  if(e.isDirectory())scan(f);else if(e.isFile())noContent(fs.readFileSync(f));
 }
}
scan(root);assert.deepEqual(fs.readdirSync(path.join(root,'dumps')),[]);
assert.deepEqual(fs.readdirSync(path.join(root,'tmp')),[]);
assert.ok(allowed.size>0);if(engine==='sqlite')assert.ok([...native].some(x=>x.endsWith('/conversations.sqlite')));
process.stdout.write(JSON.stringify({writes:[...allowed].sort(),native:[...native].sort(),dumpDisabled:true}));

}
if(require.main===module&&process.argv.length===4&&['json','sqlite'].includes(process.argv[3]))run(process.argv[2],process.argv[3]);
