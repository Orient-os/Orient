'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const source = path.resolve(__dirname, '../../..');
const matrices = ['docs/CAPABILITY_MATRIX.md', 'docs/product/CAPABILITY-AND-EVIDENCE-MATRIX.md'];
const claimFiles = ['README.md', ...matrices, 'docs/runbooks/USER-DATA-EXPORT-V1.md', 'docs/runbooks/USER-DATA-RESTORE-V1.md'];
const sample = (row) => '| Capability | Status | Evidence |\n|---|---|---|\n' + row + '\n';
const guard = () => require('../../helpers/docs-claim-guard');

test('an available but unregistered tool claim fails, even if a similarly named tool exists', () => {
  const { checkMatrix } = guard();
  const text = sample('| Web search | Implemented <!-- orient:tools web.search --> | source |');
  assert.throws(() => checkMatrix(text, new Set(['workspace.search'])), /unregistered tool web\.search/);
});
test('unclassified new positive row and promotion of planned row fail, not a silent bypass', () => {
  const { checkMatrix } = guard();
  assert.throws(() => checkMatrix(sample('| Web booking | Implemented | source |'), new Set()), /claim marker/);
  assert.throws(() => checkMatrix(sample('| Web booking | Implemented <!-- orient:not-claimed --> | source |'), new Set()), /not-claimed/);
  assert.throws(() => checkMatrix(sample('| Web booking | Planned <!-- orient:tools hotel.book --> | source |'), new Set()), /planned/);
});
test('known tool row cannot silently become non-tool or drop a claimed tool', () => {
  const { checkMatrix } = guard(), names = new Set(['workspace.read','workspace.list','workspace.search']);
  assert.throws(() => checkMatrix(sample('| Registered workspace read/list/search | Implemented <!-- orient:id=cap-workspace-reg; non-tool --> | source |'), names), /required tool claim/);
  assert.throws(() => checkMatrix(sample('| Registered workspace read/list/search | Implemented <!-- orient:id=cap-workspace-reg; tools workspace.read --> | source |'), names), /required tool claim/);
});
test('known planned row cannot be presented as a non-tool implementation to bypass registry proof', () => {
  const { checkMatrix } = guard();
  assert.throws(() => checkMatrix(sample('| Local assistant web search, voice input/output and hotel booking | Implemented <!-- orient:id=cap-planned-online; non-tool --> | source |'), new Set()), /planned capability/);
});
test('accurate planned, internal +/- verification and registered claims pass without implying device proof', () => {
  const { checkMatrix } = guard();
  const names = new Set(['workspace.read','workspace.list','workspace.search']);
  const text = sample([
    '| Registered workspace read/list/search | Implemented and verified <!-- orient:id=cap-workspace-reg; tools workspace.read, workspace.list, workspace.search --> | repository root only |',
    '| Web search | Planned <!-- orient:not-claimed --> | No registered tool |',
    '| Physical device | Not verified by CI alone <!-- orient:not-claimed --> | manual evidence required |',
    '| Runtime | Present; implementation exists <!-- orient:non-tool --> | source |'
  ].join('\n'));
  assert.equal(checkMatrix(text,names),4);
});
test('missing/duplicate/malformed claims and absent table fail closed', () => {
  const { checkMatrix } = guard();
  for(const row of [
    '| A | Implemented <!-- orient:tools workspace.read, workspace.read --> | evidence |',
    '| A | Implemented <!-- orient:tools --> | evidence |',
    '| A | Implemented <!-- orient:non-tool --> <!-- orient:tools workspace.read --> | evidence |'
  ]) assert.throws(()=>checkMatrix(sample(row),new Set(['workspace.read'])),/claim marker/);
  assert.throws(()=>checkMatrix('no table',new Set()),/capability table/);
  assert.throws(()=>checkMatrix(sample('| A | Implemented <!-- orient:non-tool --> | evidence |')+'\n'+sample('| Web search | Implemented | unsupported |'),new Set()),/capability table/);
});
test('positive CI claim needs exact same-line ORIENT Actions run reference',()=>{
  const {checkCIClaims}=guard();
  for(const line of ['CI passed','CI PASS','CI is green','CI all green','CI: 6/6 passed','Strict CI GREEN','CI: ✅','CI run #123456789 passed','CI passed [wrong](https://example.com/run/123456789)','[CI](https://github.com/Other/Repo/actions/runs/123456789) passed'])
    assert.throws(()=>checkCIClaims(line),/unsourced CI claim/);
  for(const line of [
    '[Strict CI](https://github.com/Orient-os/Orient/actions/runs/51530707192) succeeded',
    'CI passed [job](https://github.com/Orient-os/Orient/actions/runs/51530707192/job/159256105902)',
    'CI did not pass; physical device not verified.',
    'CI green is evidence only for the jobs and assertions that ran.'
  ])assert.doesNotThrow(()=>checkCIClaims(line));
});
test('CI evidence link on another line cannot launder an unsupported claim',()=>{
  const {checkCIClaims}=guard();
  assert.throws(()=>checkCIClaims('CI passed\n[unrelated](https://github.com/Orient-os/Orient/actions/runs/51530707192)'),/unsourced CI claim/);
});
test('documentation CI claims on actual repository baseline have references',()=>{
  const {checkCIClaims}=guard();
  const count=claimFiles.reduce((sum,name)=>sum+checkCIClaims(fs.readFileSync(path.join(source,name),'utf8'),name),0);
  assert.ok(count>0,'at least one affirmative CI claim must be examined');
});
test('both matrices agree with actual sealed app.js registry (disposable default local composition)',{skip:process.platform!=='linux',timeout:90000},async()=>{
  const {checkMatrix}=guard();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orient-doc-guard-')), project=path.join(root,'project');
  try{
    // Like the existing production-composition tests, use a copy without user
    // data; explicit env, no provider, no API keys, no tool execution.
    // Install locked dependencies with npm ci first; the disposable copy
    // deliberately reuses those existing node_modules (no new dependency).
    fs.cpSync(source,project,{recursive:true,filter(file){
      const rel=path.relative(source,file);if(!rel)return true;
      const top=rel.split(path.sep)[0];
      return !['.git','node_modules','data','.orient-data','coverage','test'].includes(top)&&!top.startsWith('.env');
    }});
    fs.symlinkSync(path.join(source,'node_modules'),path.join(project,'node_modules'),'junction');
    const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
    const port=listener.address().port;await new Promise((resolve,reject)=>listener.close(e=>e?reject(e):resolve()));
    const childSource=String.raw`
      const {once}=require('node:events');
      (async()=>{
        const {server,runtime}=require('./app.js');
        if(!server.listening)await once(server,'listening');
        if(!runtime.toolRegistry.sealed||!runtime.toolRegistry.authorizationRequired)throw Error('registry not sealed and authorization-bound');
        const names=runtime.toolRegistry.list().map(t=>t.name).sort();
        process.stdout.write('DOC_TOOL_REGISTRY:'+JSON.stringify(names)+'\n');
        process.kill(process.pid,'SIGTERM');
      })().catch(()=>{process.stderr.write('registry fixture failed\n');process.exitCode=1;});
    `;
    const env={NODE_ENV:'test',ORIENT_TEST_COMPOSITION:'1',ORIENT_OWNER_BOOTSTRAP_PASSWORD:'docs-fixture-bootstrap-8Z!',
      ORIENT_OWNER_EMAIL:'docs-fixture@orient.invalid',ORIENT_DATA_DIR:path.join(project,'.orient-data'),
      ORIENT_ACTION_AUDIT_DIRECTORY:path.join(root,'audit'),ORIENT_PERSISTENCE:'json',ORIENT_PERSISTENCE_PROFILE:'local',
      ORIENT_PERSISTENCE_CAPABILITIES:'',ORIENT_TENANT_ID:'local',ORIENT_DATABASE_URL:'',DATABASE_URL:'',
      ORIENT_MODEL_PROVIDER:'none',ORIENT_ANSWER_ONLY_ENABLED:'0',HOST:'127.0.0.1',PORT:String(port),
      ORIENT_BROWSER_RUNTIME_ORIGIN:'',ORIENT_ALLOW_UNSANDBOXED:'',HOME:root,TMPDIR:root,LANG:'C',TZ:'UTC'};
    const r=spawnSync(process.execPath,['-e',childSource],{cwd:project,env,shell:false,encoding:'utf8',timeout:80000,maxBuffer:2*1024*1024});
    assert.equal(r.error,undefined);assert.equal(r.status,0,r.stderr);assert.equal(r.signal,null);
    const markers=r.stdout.split('\n').filter(x=>x.startsWith('DOC_TOOL_REGISTRY:'));
    assert.equal(markers.length,1);const names=new Set(JSON.parse(markers[0].slice('DOC_TOOL_REGISTRY:'.length)));
    assert.ok(names.size>0);
    for(const name of matrices){
      const markdown=fs.readFileSync(path.join(source,name),'utf8');
      assert.ok(checkMatrix(markdown,names,name)>0);
      const missing='docs_guard.synthetic_missing';
      assert.equal(names.has(missing),false);
      const falseClaim=markdown.replace(/(orient:id=(?:cap|product)-workspace-reg; tools workspace.read, workspace.list, workspace.search)/,'$1, '+missing);
      assert.notEqual(falseClaim,markdown);
      assert.throws(()=>checkMatrix(falseClaim,names,name),/unregistered tool/);
      const promotion=markdown.replace(/(\| (?:Local assistant web search, voice input\/output and hotel booking|Web search, voice and hotel booking) \| )Planned[^<]*(<!-- orient:id=(?:cap|product)-planned-online; not-claimed -->)/,'$1Implemented $2');
      assert.notEqual(promotion,markdown);
      assert.throws(()=>checkMatrix(promotion,names,name),/planned capability/);
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

for(const text of ['CI #130 passed','CI #130 green'])test('direct CI issue-style number cannot bypass source requirement: '+text,()=>{
 assert.throws(()=>guard().checkCIClaims(text),/unsourced CI claim/);
});
const runUrl='https://github.com/Orient-os/Orient/actions/runs/51530707192';
for(const suffix of [',','.',';',':','/attempts/1','?check_suite_focus=true','#summary'])test('valid evidence run URL variant '+suffix,()=>{
 assert.doesNotThrow(()=>guard().checkCIClaims('CI passed '+runUrl+suffix));
});
test('full commit checks links identify exact revision, without claiming remote result',()=>{
 assert.doesNotThrow(()=>guard().checkCIClaims('CI passed https://github.com/Orient-os/Orient/commit/ef2e5bbe7d4609f0632d53c059aa65f752a7c1eb/checks'));
 assert.throws(()=>guard().checkCIClaims('CI passed https://github.com/Orient-os/Orient/commit/ef2e5bbe/checks'),/unsourced CI claim/);
});
test('warning/disclaimer is not a positive run claim, but separate claim still requires a reference',()=>{
 const {checkCIClaims}=guard();
 assert.doesNotThrow(()=>checkCIClaims('CI passed is not evidence of device behavior.'));
 assert.doesNotThrow(()=>checkCIClaims('CI green cannot prove that every permission works.'));
 assert.throws(()=>checkCIClaims('CI passed is not evidence of device behavior; CI #130 passed.'),/unsourced CI claim/);
});
test('unrelated second table is outside designated capability-table scope',()=>{
 const text=sample('| A | Present <!-- orient:non-tool --> | source |')+'\n| OS | Notes |\n|---|---|\n| Linux | test only |\n';
 assert.equal(guard().checkMatrix(text,new Set()),1);
});
test('positive CI claim scan returns a nonzero observed-claim count on guarded repository documents',()=>{
 let count=0;for(const f of claimFiles)count+=guard().checkCIClaims(fs.readFileSync(path.join(source,f),'utf8'),f);
 assert.ok(count>0,'at least one actual claim must have been inspected');
});
const allCurrentClaimed=new Set(['workspace.read','workspace.list','workspace.search','memory.search','memory.list','memory.add','memory.delete','memory.history','project.propose_changes','project.execute_change']);
function mutateProtected(file,title,fn){
 const markdown=fs.readFileSync(path.join(source,file),'utf8');
 const lines=markdown.split('\n'),index=lines.findIndex(x=>x.startsWith('| '+title+' |'));
 assert.ok(index>=0,'fixture must contain exact protected row');const original=lines[index];lines[index]=fn(original);assert.notEqual(lines[index],original);
 return lines.join('\n');
}
test('renaming protected registered row and marking it non-tool cannot bypass guard',()=>{
 const f=matrices[0], changed=mutateProtected(f,'Registered workspace read/list/search',l=>l.replace('Registered workspace read/list/search','Workspace capability').replace(/(orient:(?:id=[a-z0-9-]+;\s*)?)tools [^<]*?\s*-->/,'$1non-tool -->'));
 assert.throws(()=>guard().checkMatrix(changed,allCurrentClaimed,f),/protected|claim/);
});
test('renaming protected planned row and claiming non-tool implementation cannot bypass guard',()=>{
 const f=matrices[1],changed=mutateProtected(f,'Web search, voice and hotel booking',l=>l.replace('Web search, voice and hotel booking','Web search').replace(/Planned[^<]*(<!-- orient:(?:id=[a-z0-9-]+;\s*)?)not-claimed -->/,'Implemented $1non-tool -->'));
 assert.throws(()=>guard().checkMatrix(changed,allCurrentClaimed,f),/protected|claim/);
});
test('complete deletion of protected registered row fails even though remaining claims are valid',()=>{
 const f=matrices[0],changed=mutateProtected(f,'Registered workspace read/list/search',()=>null).split('\n').filter(x=>x).join('\n');
 assert.throws(()=>guard().checkMatrix(changed,allCurrentClaimed,f),/missing protected|protected row/);
});
