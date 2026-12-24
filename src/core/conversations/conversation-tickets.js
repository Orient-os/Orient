'use strict';
const {randomBytes,randomUUID,createHmac,timingSafeEqual}=require('node:crypto');
const {fail}=require('./conversation-aggregate');
function createTicketRegistry(){
  const key=randomBytes(32),pending=new Map();
  const scopeKey=p=>JSON.stringify([p.tenantId,p.userId]);
  const mac=(p,body)=>createHmac('sha256',key).update(JSON.stringify([p.tenantId,p.userId,p.sessionId,body])).digest('base64url');
  function prune(now){for(const [id,x] of pending)if(x.expires<=now)pending.delete(id);}
  function issue(p,kind,record,conversation){
    const now=performance.now();prune(now);
    const scope=scopeKey(p);
    if([...pending.values()].filter(x=>x.scope===scope).length>=2)fail('CONVERSATION_TICKET_SCOPE_LIMIT');
    if(pending.size>=256)fail('CONVERSATION_TICKET_LIMIT');
    const data={kind,conversationId:conversation?.id??randomUUID(),requestId:randomUUID(),
      generation:record.generation,conversationGeneration:conversation?.generation??1,
      createEpoch:record.createEpoch,expires:Math.floor(now+60000)};
    const body=Buffer.from(JSON.stringify(data),'utf8').toString('base64url');
    const ticket=body+'.'+mac(p,body);
    pending.set(data.requestId,{ticket,scope,expires:data.expires});
    return Object.freeze({ticket,conversationId:data.conversationId,requestId:data.requestId});
  }
  function verify(p,ticket,kind){
    if(typeof ticket!=='string'||ticket.length>1024||!(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(ticket)))fail('CONVERSATION_TICKET_INVALID');
    const [body,signature]=ticket.split('.');
    const expected=mac(p,body);
    if(!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))fail('CONVERSATION_TICKET_INVALID');
    let data;try{data=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));}catch{fail('CONVERSATION_TICKET_INVALID');}
    if(data.kind!==kind||!Number.isSafeInteger(data.expires)||data.expires<=performance.now())fail('CONVERSATION_TICKET_INVALID');
    const prior=pending.get(data.requestId);
    if(!prior||prior.ticket!==ticket)fail('CONVERSATION_TICKET_USED');
    pending.delete(data.requestId); // once authenticated, never retry the command
    return data;
  }
  // Cursor is not an admission ticket; it has no registry slot, replay is read-only.
  function cursor(p,revision,offset){
    const body=Buffer.from(JSON.stringify({revision,offset})).toString('base64url');
    return body+'.'+mac(p,'cursor:'+body);
  }
  function parseCursor(p,value,revision){
    if(typeof value!=='string'||value.length>512||!(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value)))fail('CONVERSATION_CURSOR_INVALID');
    const [body,signature]=value.split('.');
    if(!timingSafeEqual(Buffer.from(signature),Buffer.from(mac(p,'cursor:'+body))))fail('CONVERSATION_CURSOR_INVALID');
    let data;try{data=JSON.parse(Buffer.from(body,'base64url').toString());}catch{fail('CONVERSATION_CURSOR_INVALID');}
    if(data.revision!==revision||!Number.isSafeInteger(data.offset)||data.offset<0)fail('CONVERSATION_CURSOR_INVALID');
    return data.offset;
  }
  return {issue,verify,cursor,parseCursor,close(){pending.clear();key.fill(0);}};
}
module.exports={createTicketRegistry};
