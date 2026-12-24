'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const https=require('node:https'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process'),{once}=require('node:events'),{createHash}=require('node:crypto');
const catalog=require('../../../src/core/model/provider-catalog');
const {createPersistencePrincipal}=require('../../../src/core/security/persistence-principal');
const {createByokSessionGrants}=require('../../../src/core/answer-only/byok/session-grants');
const {ANSWER_SYSTEM}=require('../../../src/core/answer-only/classifier-contract');
const HOST='api.openai.com',URL='https://api.openai.com/v1/chat/completions',MODEL=catalog.get('openai').defaultModel;
const KEY='synthetic_header_marker',AUTH='Bearer '+KEY;
const BODY=JSON.stringify({model:MODEL,messages:[{role:'system',content:ANSWER_SYSTEM},{role:'user',content:'مرحبا SYNTHETIC_CURRENT'}]});
const PUBLIC='93.184.216.34';
const moduleUnderTest=()=>require('../../../src/infrastructure/model/byok-https-wire');
const pack=(options={})=>({url:URL,method:'POST',headers:{'content-type':'application/json',authorization:Buffer.from(AUTH)},body:BODY,signal:new AbortController().signal,deadline:performance.now()+5000,...options});
const payload=(text='مرحبا')=>JSON.stringify({id:'synthetic',model:MODEL,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:text}}]});
const noKey=value=>{const s=JSON.stringify(value,(_k,v)=>v instanceof Error?{message:v.message,stack:v.stack,...v}:v);for(const needle of [KEY,Buffer.from(KEY).toString('base64'),Buffer.from(KEY).toString('base64url'),Buffer.from(KEY).toString('hex'),createHash('sha256').update(KEY).digest('hex')])assert(!s.includes(needle),'canary leaked');};
const refused=code=>({transmission:'NOT_DISPATCHED',code});
function resolver(result= [PUBLIC]){
 const calls={resolve:0,cancel:0,hosts:[]};
 return {calls,createResolver:()=>({resolve4(host){calls.resolve++;calls.hosts.push(host);return typeof result==='function'?result():Promise.resolve(result);},cancel(){calls.cancel++;}})};
}
function fixture(opts={}){
 const {createByokHttpsWire}=moduleUnderTest(),r=resolver(opts.addresses),calls=[];
 const request=opts.request||(()=>{throw Error('unexpected native request');});
 const wire=createByokHttpsWire({createResolver:r.createResolver,request:(o,cb)=>{calls.push(o);return request(o,cb);},connectMs:opts.connectMs??3000,peerCheck:(socket,address)=>socket.remoteAddress==='127.0.0.1'&&socket.remoteFamily==='IPv4'&&address===PUBLIC});
 return {wire,calls,resolver:r.calls};
}
let certDir,certs;
function openssl(args,cwd){const r=spawnSync('openssl',args,{cwd,encoding:'utf8'});assert.equal(r.status,0,'openssl failed: '+r.stderr);}
function makeCerts(){
 if(certs)return certs;
 certDir=fs.mkdtempSync(path.join(os.tmpdir(),'orient-tls-fixture-'));
 openssl(['req','-x509','-newkey','rsa:2048','-nodes','-keyout','ca.key','-out','ca.pem','-days','2','-subj','/CN=ORIENT local synthetic CA'],certDir);
 openssl(['req','-newkey','rsa:2048','-nodes','-keyout','leaf.key','-out','leaf.csr','-subj','/CN='+HOST],certDir);
 fs.writeFileSync(path.join(certDir,'valid.ext'),'subjectAltName=DNS:'+HOST+'\n');
 fs.writeFileSync(path.join(certDir,'wrong.ext'),'subjectAltName=DNS:wrong.example.invalid\n');
 for(const name of ['valid','wrong'])openssl(['x509','-req','-in','leaf.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-out',name+'.pem','-extfile',name+'.ext'],certDir);
 openssl(['req','-x509','-newkey','rsa:2048','-nodes','-keyout','untrusted.key','-out','untrusted.pem','-days','1','-subj','/CN='+HOST,'-addext','subjectAltName=DNS:'+HOST],certDir);
 fs.mkdirSync(path.join(certDir,'newcerts'));fs.writeFileSync(path.join(certDir,'index.txt'),'');fs.writeFileSync(path.join(certDir,'serial'),'1000\n');
 fs.writeFileSync(path.join(certDir,'ca.cnf'),'[ca]\ndefault_ca=CA_default\n[CA_default]\ndatabase=index.txt\nnew_certs_dir=newcerts\ncertificate=ca.pem\nprivate_key=ca.key\nserial=serial\ndefault_md=sha256\npolicy=policy\nx509_extensions=leaf\n[policy]\ncommonName=supplied\n[leaf]\nsubjectAltName=DNS:'+HOST+'\n');
 openssl(['ca','-batch','-config','ca.cnf','-in','leaf.csr','-startdate','20200101000000Z','-enddate','20200102000000Z','-out','expired.pem'],certDir);
 const read=f=>fs.readFileSync(path.join(certDir,f));
 certs={ca:read('ca.pem'),valid:{key:read('leaf.key'),cert:read('valid.pem')},wrong:{key:read('leaf.key'),cert:read('wrong.pem')},expired:{key:read('leaf.key'),cert:read('expired.pem')},untrusted:{key:read('untrusted.key'),cert:read('untrusted.pem')}};
 return certs;
}
test.after(()=>{if(certDir)fs.rmSync(certDir,{recursive:true,force:true});});
async function withTls(name,handler,fn){
 const c=makeCerts(),received=[],errors=[],sockets=new Set();
 const server=https.createServer(c[name],(req,res)=>{
  const chunks=[];req.on('data',b=>chunks.push(b));req.on('end',()=>{
   received.push({method:req.method,url:req.url,headers:req.headers,body:Buffer.concat(chunks).toString('utf8'),remote:req.socket.remoteAddress});
   handler(req,res);
  });
 });
 server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});server.on('tlsClientError',()=>{});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const request=(options,cb)=>{
   // Injection at the module boundary only. Never modify native HTTPS globals.
   assert.equal(options.hostname,HOST);assert.equal(options.port,443);assert.equal(options.path,'/v1/chat/completions');assert.equal(options.method,'POST');
   assert.equal(options.servername,HOST);assert.equal(options.rejectUnauthorized,true);assert.equal(options.agent,false);assert.equal(options.family,4);assert.equal(options.autoSelectFamily,false);assert.equal(options.maxHeaderSize,16384);
   assert.deepEqual(options.headers,{authorization:AUTH,'content-type':'application/json',accept:'application/json','content-length':Buffer.byteLength(BODY),'host':HOST});
   options.lookup(HOST,{family:4,all:false},(err,address,family)=>{assert.ifError(err);assert.equal(address,PUBLIC);assert.equal(family,4);});
   options.lookup(HOST,{family:4,all:true},(err,addresses)=>{assert.ifError(err);assert.deepEqual(addresses,[{address:PUBLIC,family:4}]);});
   // Real TLS on loopback only: retain production hostname/SNI/verification,
   // substitute test port, CA and local lookup solely in this injected primitive.
   const secureContext=require('node:tls').createSecureContext({ca:c.ca,minVersion:options.minVersion});
   const q=https.request({...options,port:server.address().port,secureContext,lookup:(host,opts,done)=>done(null,'127.0.0.1',4)},cb);
   q.on('error',e=>errors.push(e.code));return q;
  };
  await fn({request,received,errors,sockets,server});
 }finally{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
}
test('fixed catalog shape rejects arbitrary URL/query/method/body/header and expired budget before DNS',async()=>{
 const f=fixture();
 for(const p of [pack({url:'https://127.0.0.1:443/v1/chat/completions'}),pack({url:URL+'?secret='+KEY}),pack({method:'GET'}),pack({body:'{}'}),pack({body:JSON.stringify({...JSON.parse(BODY),tools:[]})}),pack({headers:{authorization:Buffer.from(AUTH),'content-type':'application/json','x-user':'IDENTITY'}}),pack({deadline:performance.now()-1})]){
  const out=await f.wire(p);assert.equal(out.transmission,'NOT_DISPATCHED');noKey(out);
 }
 assert.equal(f.resolver.resolve,0);assert.equal(f.calls.length,0);
});
test('DNS rejects all special, private, mapped IPv6, malformed and mixed answers before request',async()=>{
 for(const addresses of [[],['127.0.0.1'],['10.0.0.1'],['169.254.1.1'],['172.31.0.1'],['192.168.0.1'],['100.64.0.1'],['0.2.3.4'],['224.0.0.1'],['240.0.0.1'],['192.0.2.1'],['198.18.0.1'],['198.51.100.1'],['203.0.113.1'],['192.88.99.2'],['192.31.196.1'],['192.52.193.1'],['192.175.48.1'],['::ffff:127.0.0.1'],['2001:4860:4860::8888'],['potato'],[PUBLIC,'10.0.0.1'],Array(17).fill(PUBLIC)]){
  const f=fixture({addresses});assert.deepEqual(await f.wire(pack()),refused('REMOTE_DNS_DENIED'));assert.equal(f.calls.length,0);assert.deepEqual(f.resolver.hosts,[HOST]);
 }
});
test('stalled DNS is cancelled within connection budget, no request even if resolver resolves later',async()=>{
 let resolve;const f=fixture({addresses:()=>new Promise(r=>resolve=r),connectMs:20});
 const started=performance.now(),result=await f.wire(pack());assert(performance.now()-started<2000,'DNS connection budget not enforced');assert.equal(result.transmission,'NOT_DISPATCHED');assert.equal(f.resolver.cancel,1);assert.equal(f.calls.length,0);
 resolve([PUBLIC]);await new Promise(r=>setImmediate(r));assert.equal(f.calls.length,0);
});
test('abort during DNS cancels resolver and never dispatches',async()=>{
 let resolve;const f=fixture({addresses:()=>new Promise(r=>resolve=r)}),controller=new AbortController(),pending=f.wire(pack({signal:controller.signal}));
 controller.abort();const r=await pending;assert.equal(r.transmission,'NOT_DISPATCHED');assert.equal(f.resolver.cancel,1);resolve([PUBLIC]);await new Promise(r=>setImmediate(r));assert.equal(f.calls.length,0);
});
test('real local TLS: exact options/bytes/header, synchronous copy survives original wipe, no proxy or extra user metadata',async()=>{
 // Require new module before generating any certificate or opening listener (red fails before network).
 moduleUnderTest();
 const old={...process.env};process.env.HTTPS_PROXY='http://127.0.0.1:1';process.env.HTTP_PROXY='http://127.0.0.1:1';process.env.NO_PROXY='';process.env.NODE_USE_ENV_PROXY='1';
 try{await withTls('valid',(_req,res)=>{res.setHeader('Content-Type','application/json');res.end(payload());},async({request,received})=>{
  let release;const f=fixture({request,addresses:()=>new Promise(r=>release=r)}),p=pack(),pending=f.wire(p);p.headers.authorization.fill(0);assert(p.headers.authorization.every(x=>x===0));
  release([PUBLIC,'8.8.8.8']);assert.deepEqual(await pending,{status:200,answer:'مرحبا'});
  assert.equal(f.calls.length,1);assert.equal(received.length,1);const q=received[0];
  assert.equal(q.method,'POST');assert.equal(q.url,'/v1/chat/completions');assert.equal(q.body,BODY);assert.equal(q.headers.authorization,AUTH);assert.equal(q.headers.host,HOST);assert.equal(q.headers['user-agent'],undefined);assert.equal(q.remote,'127.0.0.1');
  assert(!Object.keys(q.headers).some(k=>/tenant|user-id|session|proxy/.test(k)));
 });}finally{for(const k of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY','NODE_USE_ENV_PROXY'])if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}
});
for(const [name,expected] of [['wrong','ERR_TLS_CERT_ALTNAME_INVALID'],['expired','CERT_HAS_EXPIRED'],['untrusted','DEPTH_ZERO_SELF_SIGNED_CERT']]){
 test('real local TLS rejects '+name+' certificate with no HTTP handler invocation',async()=>{
  moduleUnderTest();
  await withTls(name,(_req,res)=>res.end(payload()),async({request,received,errors})=>{
   const f=fixture({request}),r=await f.wire(pack());assert.equal(r.transmission,'UNKNOWN');assert.equal(received.length,0);assert.equal(f.calls.length,1);assert(errors.includes(expected),JSON.stringify(errors));noKey(r);
  });
 });
}
test('real status 401, 429, 503 and redirect: one full request, no fallback or error body',async()=>{
 moduleUnderTest();
 for(const status of [401,429,503,302])await withTls('valid',(_req,res)=>{res.statusCode=status;res.setHeader('Location','https://elsewhere.invalid/?secret='+KEY);res.end(KEY);},async({request,received})=>{
  const f=fixture({request}),r=await f.wire(pack());assert.deepEqual(r,{status});assert.equal(received.length,1);assert.equal(received[0].body,BODY);assert.equal(f.calls.length,1);noKey(r);
 });
});
test('200 malformed, oversized, non-JSON, tool calls, duplicate keys and model mismatch refused; no raw response',async()=>{
 moduleUnderTest();
 const bodies=['not-json','{ "model":"other","choices":[]}',payload().replace('"content":"مرحبا"','"content":"مرحبا","tool_calls":[{}]'),payload().replace('"message":','"message":{"role":"assistant","content":"x","tool_calls":[{}]},"message":'),payload('x'.repeat(1048577)),payload().replace('"finish_reason":"stop"','"finish_reason":"length"')];
 for(const body of bodies)await withTls('valid',(_req,res)=>{res.setHeader('Content-Type','application/json');res.end(body);},async({request,received})=>{
  const f=fixture({request}),r=await f.wire(pack());assert.deepEqual(r,{status:200});assert.equal(received.length,1);assert.equal(f.calls.length,1);noKey(r);
 });
});
test('response deadline and explicit abort destroy local socket, no retry',async()=>{
 moduleUnderTest();
 for(const how of ['deadline','abort']){let accepted;const observed=new Promise(r=>accepted=r);await withTls('valid',(_req,_res)=>accepted(),async({request,received,sockets})=>{
  const f=fixture({request}),controller=new AbortController();const p=pack({signal:controller.signal,deadline:performance.now()+(how==='deadline'?1000:5000)});
  const pending=f.wire(p);if(how==='abort'){await Promise.race([observed,pending]);controller.abort();}
  const r=await pending;assert.equal(r.transmission,'UNKNOWN');assert.equal(f.calls.length,1);assert.equal(received.length,1);
  for(let i=0;i<20&&sockets.size;i++)await new Promise(r=>setTimeout(r,10));assert.equal(sockets.size,0);
 });}
});
test('owned authorization copy wiped on DNS refusal, cancellation, success and error',async t=>{
 const original=Buffer.from,owned=[];t.mock.method(Buffer,'from',function(value,...args){const b=original.call(this,value,...args);if(Buffer.isBuffer(value)&&value.toString()===AUTH)owned.push(b);return b;});
 const f=fixture({addresses:['127.0.0.1']});await f.wire(pack());assert.equal(owned.length,1);assert(owned[0].every(x=>x===0));
 let release;const g=fixture({addresses:()=>new Promise(r=>release=r)}),controller=new AbortController();const pending=g.wire(pack({signal:controller.signal}));controller.abort();await pending;release([PUBLIC]);assert.equal(owned.length,2);assert(owned.every(b=>b.every(x=>x===0)));
});
const p=createPersistencePrincipal({role:'user',tenantId:'tenant',userId:'user',sessionId:'session'}),cid='10000000-0000-4000-8000-000000000001',tid='10000000-0000-4000-8000-000000000002',input='مرحبا SYNTHETIC_CURRENT';
const selection={providerId:'openai',model:MODEL,origin:'https://api.openai.com',contextScope:'CURRENT_ONLY'},req={conversationId:cid,turnId:tid,input};
function grants(wire){const g=createByokSessionGrants({store:{readOwn:()=>({id:cid,turns:[{id:tid,state:'PENDING',input,answer:null}]})},wire});g.setKey(p,'openai',KEY);return g;}
function approve(g){const v=g.preview(p,selection,req);assert.equal(v.code,'BYOK_PREVIEW');assert.equal(g.approvePreview(p,v.handle,selection,req).code,'BYOK_PREVIEW_APPROVED');return v.handle;}
test('scoped dispatch maps upstream 429 separately from local quota, and pre-request DNS denial accurately',async()=>{
 for(const [wire,expected] of [[()=>({status:429}),{code:'REMOTE_PROVIDER_RATE_LIMITED',transmission:'SENT'}],[()=>refused('REMOTE_DNS_DENIED'),{code:'REMOTE_DNS_DENIED',transmission:'NOT_DISPATCHED'}]]){
  const g=grants(wire);assert.deepEqual(await g.dispatch(p,approve(g),selection,req),expected);assert.equal(g.stats().rate.attempts,1);
 }
});
test('trusted remaining coordinator deadline carried into wire; expired or aborted before admission has zero wire',async()=>{
 const seen=[],g=grants(packet=>{seen.push(packet);return {status:200,answer:'ok'};});
 let h=approve(g),deadline=performance.now()+500;assert.equal((await g.dispatch(p,h,selection,req,{deadline})).code,'REMOTE_ANSWER');assert.equal(seen[0].deadline,deadline);
 h=approve(g);assert.equal((await g.dispatch(p,h,selection,req,{deadline:performance.now()-1})).transmission,'NOT_DISPATCHED');assert.equal(seen.length,1);
 const c=new AbortController();c.abort();h=approve(g);assert.equal((await g.dispatch(p,h,selection,req,{signal:c.signal,deadline:performance.now()+500})).transmission,'NOT_DISPATCHED');assert.equal(seen.length,1);
});
test('production wrapper rejects any override; default peer check rejects a different actual address even with good TLS',async()=>{
 const mod=moduleUnderTest();assert.throws(()=>mod.createOpenAiHttpsWire({url:'http://elsewhere.invalid'}),/REMOTE_TRANSPORT_REQUIRED/);
 await withTls('valid',(_req,res)=>res.end(payload()),async({request,received})=>{
  const r=resolver(),wire=mod.createByokHttpsWire({createResolver:r.createResolver,request});
  assert.deepEqual(await wire(pack()),{transmission:'UNKNOWN'});
  assert.equal(received.length,0);
 });
});
test('expiry/abort racing trusted admission must not invoke wire',async()=>{
 let armed=false,n=0,calls=0;const controller=new AbortController();
 const g=createByokSessionGrants({now:()=>{if(armed&&++n===3)controller.abort();return 1000;},
  store:{readOwn:()=>({id:cid,turns:[{id:tid,state:'PENDING',input,answer:null}]})},wire:()=>{calls++;return {status:200,answer:'ok'};}});
 g.setKey(p,'openai',KEY);const h=approve(g);armed=true;
 const out=await g.dispatch(p,h,selection,req,{signal:controller.signal,deadline:performance.now()+500});assert.equal(calls,0);assert.equal(out.transmission,'NOT_DISPATCHED');
});
test('real TLS full #541 scoped dispatch: status 401/429, reflected key refusal and success',async()=>{
 moduleUnderTest();
 for(const [statusCode,answer,expected] of [[401,null,{code:'REMOTE_AUTH_FAILED',transmission:'SENT'}],[429,null,{code:'REMOTE_PROVIDER_RATE_LIMITED',transmission:'SENT'}],[200,KEY,{code:'REMOTE_PROVIDER_FAILED',transmission:'SENT'}],[200,'مرحبا',{code:'REMOTE_ANSWER',transmission:'SENT',answer:'مرحبا'}]]){
  await withTls('valid',(_req,res)=>{res.statusCode=statusCode;res.setHeader('content-type','application/json');res.end(answer===null?KEY:payload(answer));},async({request,received})=>{
   const f=fixture({request}),g=grants(f.wire),h=approve(g);const out=await g.dispatch(p,h,selection,req,{deadline:performance.now()+3000});
   assert.deepEqual(out,expected);assert.equal(received.length,1);assert.equal(received[0].body,BODY);assert.equal(f.calls.length,1);noKey(out);
  });
 }
});
test('real local TLS headers and actual chunked response cap, non-JSON and compression rejected',async()=>{
 moduleUnderTest();
 for(const variant of ['chunked','type','encoding']){
  await withTls('valid',(_req,res)=>{
   res.setHeader('content-type',variant==='type'?'text/plain':'application/json');
   if(variant==='encoding')res.setHeader('content-encoding','gzip');
   if(variant==='chunked'){res.write('x'.repeat(600000));res.write('x'.repeat(600000));res.end();}
   else res.end(payload());
  },async({request,received})=>{const f=fixture({request});assert.deepEqual(await f.wire(pack()),{status:200});assert.equal(received.length,1);assert.equal(f.calls.length,1);});
 }
});
test('local TCP peer that never completes TLS: connect budget closes socket; no HTTP body',async()=>{
 moduleUnderTest();
 const sockets=new Set(),server=require('node:net').createServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));s.resume();});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  let client;const f=fixture({connectMs:500,request:(options,cb)=>{const q=https.request({...options,port:server.address().port,lookup:(_h,_o,done)=>done(null,'127.0.0.1',4)},cb);q.on('socket',s=>client=s);return q;}});
  assert.deepEqual(await f.wire(pack()),{transmission:'UNKNOWN'});assert.equal(f.calls.length,1);assert.equal(client?.destroyed,true);
  // A TLS ClientHello can be written, but no application body before secureConnect.
  for(let i=0;i<20&&sockets.size;i++)await new Promise(r=>setTimeout(r,10));assert.equal(sockets.size,0);
 }finally{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});
test('early final status before local request finish cannot be labelled SENT',async()=>{
 const {EventEmitter}=require('node:events');
 const f=fixture({request:(_options,cb)=>{
  const request=new EventEmitter();request.destroy=()=>{};
  queueMicrotask(()=>{const res=new EventEmitter();res.statusCode=401;res.destroy=()=>{};cb(res);});
  return request;
 }});
 assert.deepEqual(await f.wire(pack()),{transmission:'UNKNOWN'});assert.equal(f.calls.length,1);
});
test('owned copy wiped after actual TLS success, certificate failure and response timeout',async t=>{
 moduleUnderTest();const original=Buffer.from,owned=[];t.mock.method(Buffer,'from',function(value,...args){const b=original.call(this,value,...args);if(Buffer.isBuffer(value)&&value.toString()===AUTH)owned.push(b);return b;});
 for(const [name,stall] of [['valid',false],['wrong',false],['valid',true]])await withTls(name,(_req,res)=>{if(!stall){res.setHeader('content-type','application/json');res.end(payload());}},async({request})=>{
  const f=fixture({request});const r=await f.wire(pack({deadline:performance.now()+(stall?500:3000)}));if(name==='valid'&&!stall)assert.equal(r.status,200);
  assert(owned.at(-1)?.every(x=>x===0));
 });
 assert.equal(owned.length,3);
});
test('authorization controls including final line feed and non-ASCII fail before DNS',async()=>{
 const f=fixture();for(const suffix of ['\n','\r','\u0000','é']){const q=pack();q.headers.authorization=Buffer.from(AUTH+suffix);assert.deepEqual(await f.wire(q),refused('REMOTE_REQUEST_INVALID'));}
 assert.equal(f.resolver.resolve,0);assert.equal(f.calls.length,0);
});
test('detector self-test catches raw/derived key in errors/status/receipt/log',()=>{
 for(const v of [KEY,Buffer.from(KEY).toString('base64'),Buffer.from(KEY).toString('base64url'),Buffer.from(KEY).toString('hex'),createHash('sha256').update(KEY).digest('hex')]){
  for(const sink of [{status:v},{receipt:v},new Error(v),{log:[v]}])assert.throws(()=>noKey(sink),/canary leaked/);
 }
});
test('DNS and native initiation failures sanitize error text, no console logs',async t=>{
 const logs=['log','warn','error'].map(name=>t.mock.method(console,name,()=>{throw Error('unexpected log');}));
 const a=fixture({addresses:()=>Promise.reject(Error(KEY))}),b=fixture({request:()=>{throw Error(KEY);}});
 assert.deepEqual(await a.wire(pack()),refused('REMOTE_DNS_FAILED'));assert.deepEqual(await b.wire(pack()),{transmission:'UNKNOWN'});
 assert.equal(a.calls.length,0);assert.equal(b.calls.length,1);for(const spy of logs)assert.equal(spy.mock.callCount(),0);
});
test('pinned native option seam selects first verified IPv4, rejects unexpected lookup, requires matching authorized peer',async()=>{
 const {EventEmitter}=require('node:events'),mod=moduleUnderTest(),r=resolver([PUBLIC,'8.8.8.8']);let calls=0,finished=0;
 const wire=mod.createByokHttpsWire({createResolver:r.createResolver,request:(options,cb)=>{
  calls++;options.lookup('evil.invalid',{family:4},e=>assert.ok(e));options.lookup(HOST,{family:6},e=>assert.ok(e));
  options.lookup(HOST,{family:4},(e,ip,family)=>{assert.ifError(e);assert.equal(ip,PUBLIC);assert.equal(family,4);});
  const req=new EventEmitter(),socket=new EventEmitter();socket.authorized=true;socket.remoteFamily='IPv4';socket.remoteAddress=PUBLIC;socket.destroy=()=>{};
  req.destroy=()=>{};
  req.end=bytes=>{assert.equal(bytes.toString(),BODY);finished++;req.emit('finish');const res=new EventEmitter();res.statusCode=401;res.destroy=()=>{};cb(res);};
  queueMicrotask(()=>{req.emit('socket',socket);socket.emit('secureConnect');});return req;
 }});
 assert.deepEqual(await wire(pack()),{status:401});assert.equal(calls,1);assert.equal(finished,1);assert.equal(r.calls.resolve,1);
});
test('partial local TLS response cannot outlive the remaining read deadline',async()=>{
 moduleUnderTest();
 await withTls('valid',(_req,res)=>{res.setHeader('content-type','application/json');res.write('{"choices":[');},async({request,received,sockets})=>{
  const f=fixture({request}),r=await f.wire(pack({deadline:performance.now()+1000}));assert.deepEqual(r,{transmission:'UNKNOWN'});assert.equal(received.length,1);assert.equal(f.calls.length,1);
  for(let i=0;i<20&&sockets.size;i++)await new Promise(r=>setTimeout(r,10));assert.equal(sockets.size,0);
 });
});
test('valid text response with exactly one completed choice but different model is a provider failure',async()=>{
 moduleUnderTest();
 const different={id:'synthetic',model:'different-model',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'valid text'}}]};
 await withTls('valid',(_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(different));},async({request,received})=>{
  const f=fixture({request}),g=grants(f.wire),h=approve(g);
  const out=await g.dispatch(p,h,selection,req,{deadline:performance.now()+3000});
  assert.deepEqual(out,{code:'REMOTE_PROVIDER_FAILED',transmission:'SENT'});assert.equal(received.length,1);assert.equal(f.calls.length,1);
 });
});
