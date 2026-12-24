'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
function permitted(root,p){
  if(!path.isAbsolute(p))return false;
  const file=path.normalize(p.replace(/ \(deleted\)$/,''));
  const repo=path.join(root,'repo'),agent=path.join(repo,'data','agent');
  if([repo,path.join(repo,'data'),agent,'/dev/null'].includes(file))return true;
  return ['conversations-v2','.orient-maintenance.lock'].some(name=>{
    const base=path.join(agent,name);return file===base||file.startsWith(base+path.sep);
  });
}
const PRLIMIT='/usr/bin/prlimit', STRACE='/usr/bin/strace';
const ENV_KEYS=['HOME','LANG','LC_ALL','NODE_OPTIONS','ORIENT_LOG_DIR','ORIENT_TEST_CANARY_NONCE','TEMP','TMP','TMPDIR','TZ','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME'];
function launchCanary(executable,args,options){
  // Assert the real launch boundary; would reject the former shell-based harness.
  assert.equal(executable,PRLIMIT,'canary launch must not use a shell');
  assert.deepEqual(args.slice(0,2),['--core=0:0','--']);
  assert.ok(args[2]===process.execPath||args[2]===STRACE);
  assert.equal(options.shell,false);
  assert.deepEqual(Object.keys(options.env).sort(),ENV_KEYS.slice().sort());
  assert.ok(!args.includes(options.env.ORIENT_TEST_CANARY_NONCE));
  return spawnSync(PRLIMIT,args,options);
}
const skipReason=process.platform!=='linux'?'native Linux canary required':
  !fs.existsSync(PRLIMIT)?'/usr/bin/prlimit unavailable; cannot verify zero hard/soft core limit':false;
for(const engine of ['json','sqlite'])test(engine+' isolated canary actual JS write paths, native writable descriptors and disabled dumps',{skip:skipReason},()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-canary-'));
 try{
  for(const n of ['repo','tmp','home','xdg','logs','dumps'])fs.mkdirSync(path.join(root,n),{mode:0o700});
  assert.equal(permitted(root,path.join(root,'repo','orient.log')),false);
  assert.equal(permitted(root,path.join(root,'repo','data','agent','conversations-v2','history.json')),true);
  assert.equal(permitted(root,path.join(root,'repo','data','agent','conversations-v2','..','log')),false);
  assert.equal(permitted(root,path.join(root,'tmp','escaped')),false);
  const nonce=randomUUID(),needles=['CANARY_INPUT_'+nonce,'CANARY_ANSWER_'+nonce].flatMap(x=>[x,Buffer.from(x).toString('base64'),Buffer.from(x).toString('base64url'),Buffer.from(x).toString('hex'),createHash('sha256').update(x).digest('hex')]);
  const env={LANG:'C',LC_ALL:'C',TZ:'UTC',ORIENT_TEST_CANARY_NONCE:nonce,HOME:path.join(root,'home'),TMPDIR:path.join(root,'tmp'),TMP:path.join(root,'tmp'),TEMP:path.join(root,'tmp'),XDG_DATA_HOME:path.join(root,'xdg'),XDG_CACHE_HOME:path.join(root,'xdg'),XDG_CONFIG_HOME:path.join(root,'xdg'),ORIENT_LOG_DIR:path.join(root,'logs'),NODE_OPTIONS:''};
  const child=path.resolve(__dirname,'../../helpers/conversation-canary-child.js');
  const trace=process.env.ORIENT_CONVERSATION_SYSCALL_TRACE==='1';
  const command=trace?[STRACE,'-ff','-qq','-yy','-e','trace=open,openat,openat2,creat,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat,truncate,ftruncate','-o',path.join(root,'trace.log'),process.execPath,child,root,engine]:[process.execPath,child,root,engine];
  const r=launchCanary(PRLIMIT,['--core=0:0','--',...command],{cwd:root,env,shell:false,encoding:'utf8',timeout:30000});
  assert.equal(r.error,undefined);
  for(const n of needles)assert.ok(!r.stdout.includes(n)&&!r.stderr.includes(n),'canary escaped diagnostic stream');
  assert.equal(r.status,0,r.stderr);assert.equal(r.signal,null);
  const report=JSON.parse(r.stdout);assert.equal(report.dumpDisabled,true);
  assert.ok(report.writes.every(p=>p.startsWith(path.join(root,'repo')+path.sep)||p===path.join(root,'repo')));
  assert.ok(report.native.every(p=>p.startsWith(path.join(root,'repo')+path.sep)));
  if(trace){
    const traceLog=fs.readdirSync(root).filter(n=>/^trace\.log\.\d+$/.test(n)).map(n=>fs.readFileSync(path.join(root,n),'utf8')).join('\n');
    const mutations=traceLog.split('\n').filter(line=>/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_TMPFILE|\b(?:creat|rename(?:at2?)?|unlink(?:at)?|mkdir(?:at)?|truncate|ftruncate)\(/.test(line)&&!/ = -1 /.test(line));
    assert.ok(mutations.length>0);
    for(const line of mutations){
      const quoted=[...line.matchAll(/"([^"]+)"/g)].map(m=>m[1]);
      // -yy resolves ftruncate's writable fd and dirfd-based opens.
      const descriptors=[...line.matchAll(/\d+<([^>]+)>/g)].map(m=>m[1]);
      assert.ok(quoted.every(p=>p.startsWith('/')),'unresolved relative mutation: '+line);
      const destinations=[...quoted,...descriptors].filter(p=>p.startsWith('/'));
      assert.ok(destinations.length>0,'unresolved mutation: '+line);
      assert.ok(destinations.every(p=>permitted(root,p)),'unexpected mutation: '+line);
    }
  }
  assert.match(r.stderr,/^$|ExperimentalWarning|SQLite/i); // no application text diagnostics
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
