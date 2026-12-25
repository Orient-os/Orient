'use strict';

const {classifyText,validateDisposition}=require('./classifier-contract');

// This is the deliberately non-inference public composition at 01C-1.
// The separately tested model coordinator remains unreachable from it.
// No provider or readiness capability is accepted, even from composition.
function createDeterministicAnswerCoordinator(store){
  if(typeof store?.recordLocalNotReady!=='function'||typeof store?.recordLocalStaticReply!=='function')
    throw new Error('CONVERSATION_STORAGE_UNAVAILABLE');
  return Object.freeze({
    submit(principal,{kind,ticket,input},lease){
      const disposition=validateDisposition(classifyText(input));
      return disposition==='ANSWER_ONLY'
        ?store.recordLocalNotReady(principal,kind,ticket,input,lease)
        :store.recordLocalStaticReply(principal,kind,ticket,input,disposition,lease);
    }
  });
}
module.exports={createDeterministicAnswerCoordinator};
