'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const PRLIMIT='/usr/bin/prlimit',STRACE='/usr/bin/strace';
function allowed(root,f){
 const p=path.normalize(f.replace(/ \(deleted\)$/,'')),repo=path.join(root,'repo'),agent=path.join(repo,'data','agent');
 return [repo,path.join(repo,'data'),agent,'/dev/null'].includes(p)||['conversations-v2','.orient-maintenance.lock'].some(n=>p===path.join(agent,n)||p.startsWith(path.join(agent,n)+path.sep));
}
const skip=process.platform!=='linux'?'Linux descriptor/core limit proof required':!fs.existsSync(PRLIMIT)?'prlimit unavailable':false;
for(const engine of ['json','sqlite'])for(const mode of ['canary','revoked-canary'])test(engine+' answer-only isolated synthetic loopback '+mode,{skip},()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-answer-canary-'));
 try{
  for(const n of ['repo','tmp','home','xdg','logs','dumps'])fs.mkdirSync(path.join(root,n),{mode:0o700});
  const nonce=randomUUID(),needles=['ANSWER_INPUT_'+nonce,'ANSWER_OUTPUT_'+nonce].flatMap(x=>[x,Buffer.from(x).toString('base64'),Buffer.from(x).toString('base64url'),Buffer.from(x).toString('hex'),createHash('sha256').update(x).digest('hex')]);
  const env={LANG:'C',LC_ALL:'C',TZ:'UTC',ORIENT_TEST_ANSWER_NONCE:nonce,HOME:path.join(root,'home'),TMPDIR:path.join(root,'tmp'),TMP:path.join(root,'tmp'),TEMP:path.join(root,'tmp'),XDG_DATA_HOME:path.join(root,'xdg'),XDG_CACHE_HOME:path.join(root,'xdg'),XDG_CONFIG_HOME:path.join(root,'xdg'),ORIENT_LOG_DIR:path.join(root,'logs'),NODE_OPTIONS:''};
  const child=path.resolve(__dirname,'../../../helpers/answer-only-fixture-child.js');
  const trace=process.env.ORIENT_ANSWER_ONLY_SYSCALL_TRACE==='1';
  const args=trace?[STRACE,'-ff','-qq','-yy','-s','0','-e','trace=open,openat,openat2,creat,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat,truncate,ftruncate,connect,sendto,sendmsg','-o',path.join(root,'trace.log'),process.execPath,child,root,engine,mode]:[process.execPath,child,root,engine,mode];
  const r=spawnSync(PRLIMIT,['--core=0:0','--',...args],{cwd:root,env,shell:false,encoding:'utf8',timeout:30000});
  assert.equal(r.error,undefined);assert.equal(r.status,0,r.stderr);assert.equal(r.signal,null);
  for(const n of needles)assert.ok(!r.stdout.includes(n)&&!r.stderr.includes(n),'canary escaped diagnostics');
  const report=JSON.parse(r.stdout);assert.equal(report.dumpDisabled,true);assert.ok(report.writes.every(p=>allowed(root,p)));assert.ok(report.native.every(p=>allowed(root,p)));
  if(trace){
   const lines=fs.readdirSync(root).filter(n=>/^trace\.log\.\d+$/.test(n)).flatMap(n=>fs.readFileSync(path.join(root,n),'utf8').split('\n'));
   for(const n of needles)assert.ok(!lines.some(l=>l.includes(n)),'trace retained synthetic content');
   const mutations=lines.filter(l=>/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_TMPFILE|\b(?:creat|rename(?:at2?)?|unlink(?:at)?|mkdir(?:at)?|truncate|ftruncate)\(/.test(l)&&!/ = -1 /.test(l));
   assert.ok(mutations.length>0);
   for(const line of mutations){
    const quoted=[...line.matchAll(/"([^"]+)"/g)].map(m=>m[1]),descriptors=[...line.matchAll(/\d+<([^>]+)>/g)].map(m=>m[1]);
    assert.ok(quoted.every(p=>p.startsWith('/')),'unresolved mutation');
    const paths=[...quoted,...descriptors].filter(p=>p.startsWith('/'));assert.ok(paths.length>0);assert.ok(paths.every(p=>allowed(root,p)),'unexpected mutation');
   }
   const connections=lines.filter(l=>/\bconnect\(/.test(l));assert.ok(connections.length>0);
   const localhost=/inet_addr\("127\.0\.0\.1"\)|inet_pton\(AF_INET6, "::1"/;
   for(const l of connections)assert.match(l,localhost,'unresolved or non-loopback connect');
   for(const l of lines.filter(l=>/\b(?:sendto|sendmsg)\(/.test(l))){
    if(/sa_family=/.test(l))assert.match(l,localhost,'non-loopback network destination');
    else assert.match(l,/TCP:\[127\.0\.0\.1:\d+->127\.0\.0\.1:\d+\]/,'unresolved connected socket');
   }
   // Tracing can itself expose message contents. Trace only synthetic data,
   // do not publish trace files, and never claim an OS egress policy from it.
  }
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
