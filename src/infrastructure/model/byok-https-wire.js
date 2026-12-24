'use strict';

const https=require('node:https');
const dns=require('node:dns');
const net=require('node:net');
const tls=require('node:tls');
const {types}=require('node:util');
const catalog=require('../../core/model/provider-catalog');
const policy=require('../../core/model/provider-request-policy');
const {ANSWER_LIMIT}=require('../../core/conversations/conversation-aggregate');

const HOST='api.openai.com',PORT=443,PATH='/v1/chat/completions';
const URL='https://'+HOST+PATH;
const MAX_DNS=16,CONNECT_MS=10000,TOTAL_MS=30000;
const deny=(code)=>Object.freeze({transmission:'NOT_DISPATCHED',code});
const unknown=()=>Object.freeze({transmission:'UNKNOWN'});
const status=(n,answer)=>Object.freeze(answer===undefined?{status:n}:{status:n,answer});
function plain(o){return !!o&&typeof o==='object'&&!types.isProxy(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o));}
function fields(o,names){
  if(!plain(o)||Reflect.ownKeys(o).length!==names.length)throw new Error('REMOTE_REQUEST_INVALID');
  const d=Object.getOwnPropertyDescriptors(o);
  if(!names.every(k=>Object.hasOwn(d,k)&&Object.hasOwn(d[k],'value')&&d[k].enumerable))throw new Error('REMOTE_REQUEST_INVALID');
  return names.map(k=>d[k].value);
}
function validPacket(packet){
  try{
    const [url,method,headers,body,signal,deadline]=fields(packet,['url','method','headers','body','signal','deadline']);
    const [contentType,authorization]=fields(headers,['content-type','authorization']);
    const c=catalog.get('openai');
    if(c.endpoint!=='https://'+HOST+'/v1'||url!==URL||method!=='POST'||contentType!=='application/json'||
       !Buffer.isBuffer(authorization)||authorization.length<23||authorization.length>519||
       !/^Bearer [A-Za-z0-9._~+\/=\-]{16,512}$/.test(authorization.toString('latin1'))||
       typeof body!=='string'||!body.isWellFormed()||Buffer.byteLength(body,'utf8')>policy.MAX_REQUEST_BYTES||
       !(signal instanceof AbortSignal)||typeof deadline!=='number'||!Number.isFinite(deadline)||deadline>performance.now()+TOTAL_MS)
      return null;
    // Validate canonical projection without modifying a byte of the outbound body.
    const parsed=JSON.parse(body),[model,messages]=fields(parsed,['model','messages']);
    if(model!==c.defaultModel||policy.prepareRequest(c,{model,messages}).serialized!==body)return null;
    return {body,authorization,signal,deadline};
  }catch{return null;}
}

// Conservative IANA special-purpose IPv4 blocks plus multicast/reserved.
// All answers must be acceptable, even though only the first is selected.
const denyRanges=Object.freeze([
 ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
 ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],
 ['192.88.99.0',24],['192.168.0.0',16],['192.175.48.0',24],['198.18.0.0',15],['198.51.100.0',24],
 ['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]
]);
const ipNumber=s=>s.split('.').reduce((n,o)=>(n*256+Number(o))>>>0,0);
const ranges=denyRanges.map(([base,bits])=>[ipNumber(base),2**(32-bits)]);
function publicV4(address){
  if(typeof address!=='string'||net.isIP(address)!==4)return false;
  const n=ipNumber(address);
  return !ranges.some(([base,size])=>n>=base&&n<base+size);
}
function pin(result){
  if(!Array.isArray(result)||types.isProxy(result)||result.length<1||result.length>MAX_DNS)return null;
  const addresses=[];
  for(let i=0;i<result.length;i++){
    const descriptor=Object.getOwnPropertyDescriptor(result,String(i));
    if(!descriptor||!Object.hasOwn(descriptor,'value')||!publicV4(descriptor.value))return null;
    addresses.push(descriptor.value);
  }
  return addresses[0];
}
function pinnedLookup(address){
  return (hostname,options,callback)=>{
    if(hostname!==HOST||!options||options.family!==4&&options.family!==0&&options.family!==undefined)
      return callback(new Error('REMOTE_DNS_DENIED'));
    if(options.all)return callback(null,[{address,family:4}]);
    return callback(null,address,4);
  };
}

// Native JSON.parse accepts duplicate keys. Reject duplicates and excessive
// structure before parsing; strings are decoded with the native JSON parser.
function parseUnique(raw){
  let i=0,nodes=0;
  const bad=()=>{throw new Error('REMOTE_RESPONSE_INVALID');};
  function ws(){while(i<raw.length&&/[ \n\r\t]/.test(raw[i]))i++;}
  function str(){
    if(raw[i]!=='"')bad();
    const start=i++;
    while(i<raw.length){
      const ch=raw[i++];
      if(ch==='"')return JSON.parse(raw.slice(start,i));
      if(ch==='\\'){if(i>=raw.length)bad();i++;}
      else if(ch.charCodeAt(0)<32)bad();
    }
    bad();
  }
  function value(depth){
    if(depth>32||++nodes>100000)bad();
    ws();
    if(raw[i]==='{'){
      i++;ws();const keys=new Set();if(raw[i]==='}'){i++;return;}
      while(true){
        ws();const key=str();if(keys.has(key))bad();keys.add(key);
        ws();if(raw[i++]!==':')bad();value(depth+1);ws();
        const next=raw[i++];if(next==='}')return;if(next!==',')bad();
      }
    }else if(raw[i]==='['){
      i++;ws();if(raw[i]===']'){i++;return;}
      while(true){value(depth+1);ws();const next=raw[i++];if(next===']')return;if(next!==',')bad();}
    }else if(raw[i]==='"')str();
    else{
      const token=/(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
      token.lastIndex=i;const match=token.exec(raw);if(!match)bad();i=token.lastIndex;
    }
  }
  value(0);ws();if(i!==raw.length)bad();
  return JSON.parse(raw);
}
function forbiddenPayload(value){
  if(!value||typeof value!=='object')return false;
  return Object.keys(value).some(k=>k==='tool_calls'||k==='function_call'||forbiddenPayload(value[k]));
}
function answerFrom(chunks,total){
  try{
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total));
    const p=parseUnique(raw);
    if(!plain(p)||p.model!==catalog.get('openai').defaultModel||forbiddenPayload(p)||!Array.isArray(p.choices)||p.choices.length!==1)return null;
    const c=p.choices[0],m=c?.message;
    if(!plain(c)||c.finish_reason!=='stop'||!plain(m)||m.role!=='assistant'||
       (Object.hasOwn(m,'refusal')&&m.refusal!==null)||typeof m.content!=='string'||!m.content.trim()||
       !m.content.isWellFormed()||m.content.length>ANSWER_LIMIT)return null;
    return m.content;
  }catch{return null;}
}

// Internal trusted dependency seam, not a user/configuration option. Tests
// provide a local request primitive. The production wrapper below never
// accepts arguments and binds the native resolver/request.
function createByokHttpsWire({request,createResolver,connectMs=CONNECT_MS,peerCheck}={}){
  if(typeof request!=='function'||typeof createResolver!=='function'||!Number.isInteger(connectMs)||
     connectMs<1||connectMs>CONNECT_MS)throw new TypeError('REMOTE_TRANSPORT_REQUIRED');
  const checkPeer=peerCheck===undefined?(socket,address)=>socket.remoteFamily==='IPv4'&&socket.remoteAddress===address:peerCheck;
  if(typeof checkPeer!=='function')throw new TypeError('REMOTE_TRANSPORT_REQUIRED');
  return function wire(packet){
    const p=validPacket(packet);
    if(!p)return Promise.resolve(deny('REMOTE_REQUEST_INVALID'));
    if(p.signal.aborted)return Promise.resolve(deny('REMOTE_PRE_DISPATCH_ABORTED'));
    if(p.deadline<=performance.now())return Promise.resolve(deny('REMOTE_PRE_DISPATCH_TIMEOUT'));
    // Non-async entry: the caller wipes its Buffer immediately when we return.
    let owned,bytes;
    try{owned=Buffer.from(p.authorization);bytes=Buffer.from(p.body,'utf8');}
    catch{owned?.fill(0);return Promise.resolve(deny('REMOTE_REQUEST_INVALID'));}
    return new Promise(resolve=>{
      let finished=false,resolver,req,res,socket,nativeStarted=false,bodyFinished=false,finalStatus=null,
        totalTimer,connectTimer;
      const chunks=[];let total=0;
      const before=(code)=>nativeStarted?unknown():deny(code);
      const settle=out=>{
        if(finished)return;
        finished=true;clearTimeout(totalTimer);clearTimeout(connectTimer);
        p.signal.removeEventListener('abort',cancel);
        owned.fill(0);
        try{resolver?.cancel();}catch{}
        try{res?.destroy();}catch{}
        try{req?.destroy();}catch{}
        try{socket?.destroy();}catch{}
        resolve(out);
      };
      const cancel=()=>settle(before('REMOTE_PRE_DISPATCH_ABORTED'));
      const timeout=()=>settle(before('REMOTE_PRE_DISPATCH_TIMEOUT'));
      const remaining=()=>p.deadline-performance.now();
      function sentStatus(answer){return bodyFinished&&finalStatus!==null?status(finalStatus,answer):unknown();}
      p.signal.addEventListener('abort',cancel,{once:true});
      if(p.signal.aborted){cancel();return;}
      totalTimer=setTimeout(timeout,Math.max(0,remaining()));
      connectTimer=setTimeout(timeout,Math.max(0,Math.min(connectMs,remaining())));
      try{
        resolver=createResolver();
        const resolved=resolver.resolve4(HOST);
        Promise.resolve(resolved).then(addresses=>{
          if(finished)return;
          if(p.signal.aborted){cancel();return;}
          if(remaining()<=0){timeout();return;}
          const address=pin(addresses);
          if(!address){settle(deny('REMOTE_DNS_DENIED'));return;}
          const options={
            protocol:'https:',hostname:HOST,port:PORT,path:PATH,method:'POST',
            servername:HOST,agent:false,family:4,autoSelectFamily:false,maxHeaderSize:16384,
            rejectUnauthorized:true,minVersion:'TLSv1.2',checkServerIdentity:tls.checkServerIdentity,
            lookup:pinnedLookup(address),
            headers:Object.freeze({authorization:owned.toString('utf8'),'content-type':'application/json',
              accept:'application/json','content-length':bytes.length,host:HOST})
          };
          // The adapter-owned copy is no longer needed once the bounded header
          // is constructed. Node/JS string copies cannot be securely erased.
          owned.fill(0);
          if(p.signal.aborted){cancel();return;}
          if(remaining()<=0){timeout();return;}
          nativeStarted=true;
          try{
            req=request(options,response=>{
              if(finished){response.destroy();return;}
              res=response;
              res.on('aborted',()=>settle(unknown()));
              res.on('error',()=>settle(unknown()));
              res.on('close',()=>{if(!finished)settle(unknown());});
              const n=res.statusCode;
              if(!Number.isInteger(n)||n<200||n>599){settle(unknown());return;}
              finalStatus=n;
              if(!bodyFinished){settle(unknown());return;}
              if(n!==200){settle(sentStatus());return;}
              const type=res.headers['content-type'],encoding=res.headers['content-encoding'],length=res.headers['content-length'];
              if(typeof type!=='string'||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)||
                 (encoding!==undefined&&encoding!=='identity')||
                 (length!==undefined&&(!/^\d+$/.test(length)||Number(length)>policy.MAX_RESPONSE_BYTES))){
                settle(sentStatus());return;
              }
              res.on('data',chunk=>{
                if(finished)return;
                total+=chunk.length;
                if(total>policy.MAX_RESPONSE_BYTES){settle(sentStatus());return;}
                chunks.push(chunk);
              });
              res.on('end',()=>{
                if(finished)return;
                if(!res.complete||remaining()<=0||p.signal.aborted){settle(unknown());return;}
                const answer=answerFrom(chunks,total);
                settle(sentStatus(answer===null?undefined:answer));
              });
            });
            if(finished){req.destroy();return;}
            req.on('error',()=>settle(unknown()));
            req.on('close',()=>{if(!finished&&!res)settle(unknown());});
            req.on('upgrade',(_r,s)=>{s.destroy();settle(unknown());});
            req.on('finish',()=>{bodyFinished=true;});
            req.on('socket',s=>{
              socket=s;
              if(finished){s.destroy();return;}
              // No HTTP body is queued until verified TLS and the chosen peer.
              s.once('secureConnect',()=>{
                if(finished)return;
                if(p.signal.aborted||remaining()<=0){timeout();return;}
                try{
                  if(s.authorized!==true||!checkPeer(s,address)){settle(unknown());return;}
                  clearTimeout(connectTimer);req.end(bytes);
                }catch{settle(unknown());}
              });
            });
          }catch{settle(unknown());}
        },()=>settle(before('REMOTE_DNS_FAILED'))).catch(()=>settle(before('REMOTE_DNS_FAILED')));
      }catch{settle(before('REMOTE_DNS_FAILED'));}
    });
  };
}
function createOpenAiHttpsWire(){
  if(arguments.length!==0)throw new TypeError('REMOTE_TRANSPORT_REQUIRED');
  return createByokHttpsWire({request:(options,callback)=>https.request(options,callback),
    createResolver:()=>new dns.promises.Resolver()});
}
module.exports={createOpenAiHttpsWire,createByokHttpsWire};
