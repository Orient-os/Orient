'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseKnowledgeAssessment, assessPublicClaimEvidence, decideSearchOffer,
  isWebAnswerEndState
} = require('../../../../src/core/answer-only/web-answer-contract');

const known = '{"unsure":false,"reason":"sufficient"}';
const unsure = '{"unsure":true,"reason":"missing_information"}';
const clear = Object.freeze({kind:'general',evidence:'not_required'});
const verified = Object.freeze({kind:'public_current',evidence:'verified'});
const unverified = Object.freeze({kind:'public_current',evidence:'unverified'});
const scope = a => ({disposition:'ANSWER_ONLY',assessment:a,claim:clear});
const pick = (assessment,claim=clear,disposition='ANSWER_ONLY') =>
  decideSearchOffer({disposition,assessment,claim});

test('strict canonical pair accepts each declared uncertainty reason', () => {
  for (const reason of ['missing_information','freshness_required','conflicting_information','insufficient_evidence']) {
    const result = parseKnowledgeAssessment(JSON.stringify({unsure:true,reason}));
    assert.deepEqual(result,{unsure:true,reason});
    assert.equal(Object.isFrozen(result),true);
  }
  assert.deepEqual(parseKnowledgeAssessment(known),{unsure:false,reason:'sufficient'});
});

test('strict assessment rejects duplicates, wrong type, extra, mismatch and nonliteral output', () => {
  for(const input of [
    null,{},true,'', 'null','{"unsure":true,"reason":"sufficient"}',
    '{"unsure":false,"reason":"missing_information"}',
    '{"unsure":"true","reason":"missing_information"}',
    '{"unsure":true,"unsure":false,"reason":"missing_information"}',
    '{"unsure":true,"reason":"missing_information","tool":"search"}',
    '{"unsure":true,"reason":"unknown"}',
    unsure+'\n{}', 'x'.repeat(257), '{"unsure":true,"reason":"missing_information"}\u00a0'
  ]) assert.equal(parseKnowledgeAssessment(input),null);
});

test('4 decision cells produce at most one offer and no authority', () => {
  for (const [assessment,claim,reasons] of [
    [known,clear,[]],[unsure,clear,['MODEL_UNSURE']],
    [known,unverified,['GUARD_UNVERIFIED_PUBLIC_CLAIM']],
    [unsure,unverified,['MODEL_UNSURE','GUARD_UNVERIFIED_PUBLIC_CLAIM']]
  ]) {
    const result=pick(assessment,claim);
    assert.equal(result.offer,reasons.length>0);
    assert.deepEqual(result.reasons,reasons);
    assert.equal(result.networkAuthorized,false);
    assert.equal(result.suppressClaim,claim===unverified || assessment===unsure);
    assert.equal(Object.isFrozen(result),true);
    assert.equal(Object.isFrozen(result.reasons),true);
  }
});

test('a verified public-current claim can be answered without a false offer', () => {
  const result=pick(known,verified);
  assert.equal(result.offer,false);
  assert.equal(result.suppressClaim,false);
  assert.equal(result.networkAuthorized,false);
});

test('claimed public external access without verification suppresses claim and offers only', () => {
  const result=pick(known,{kind:'public_access_claim',evidence:'unverified'});
  assert.deepEqual(result.reasons,['GUARD_UNVERIFIED_PUBLIC_CLAIM']);
  assert.equal(result.suppressClaim,true);
  assert.equal(result.networkAuthorized,false);
});

test('non-answer dispositions are excluded even if both signals are present', () => {
  for(const d of ['ACTION','CLARIFY','UNSUPPORTED_ACTION','toString',null]) {
    const result=pick(unsure,unverified,d);
    assert.equal(result.offer,false);
    assert.equal(result.networkAuthorized,false);
    assert.deepEqual(result.reasons,[]);
  }
});

test('private action or unresolved context never becomes a search offer', () => {
  for(const kind of ['private_access','unsupported_action','missing_context']) {
    const result=pick(unsure,{kind,evidence:'not_required'});
    assert.equal(result.offer,false);
    assert.equal(result.suppressClaim,true);
  }
});

test('malformed assessment by itself produces no offer and suppresses claim', () => {
  for(const input of [undefined,null,'bad', '{}']) {
    const result=pick(input);
    assert.equal(result.offer,false);
    assert.equal(result.suppressClaim,true);
    assert.deepEqual(result.reasons,[]);
  }
});

test('an independent valid guard finding remains distinct from malformed model output', () => {
  const result=pick('bad',unverified);
  assert.deepEqual(result.reasons,['GUARD_UNVERIFIED_PUBLIC_CLAIM']);
  assert.equal(result.offer,true);
  assert.equal(result.suppressClaim,true);
  assert.equal(result.networkAuthorized,false);
});

test('invalid guard input fails closed and cannot elicit an offer', () => {
  for(const c of [null,{}, {kind:'general',evidence:'verified'},
    {kind:'public_current',evidence:'not_required'}, {kind:'public_current',evidence:'fake'},
    {kind:'public_current',evidence:'unverified',approve:true}]) {
    const result=pick(unsure,c);
    assert.equal(result.offer,false);
    assert.equal(result.suppressClaim,true);
  }
});

test('shape guards do not invoke accessors on input or guard findings', () => {
  let calls=0;
  const c={kind:'public_current',get evidence(){calls++;return 'verified';}};
  assert.equal(assessPublicClaimEvidence(c),null);
  const opts={...scope(known),get claim(){calls++;return unverified;}};
  const result=decideSearchOffer(opts);
  assert.equal(result.offer,false);
  assert.equal(result.suppressClaim,true);
  assert.equal(calls,0);
});

test('unknown, inherited and symbol fields do not authorize an offer', () => {
  const opts=scope(unsure);
  for(const input of [null,Object.create(opts),{...opts,[Symbol()]:true},{...opts,allow:true}]) {
    const result=decideSearchOffer(input);
    assert.equal(result.offer,false);
    assert.equal(result.networkAuthorized,false);
  }
});

test('end state vocabulary is closed and cannot represent success for an unknown code', () => {
  for(const state of ['KNOWLEDGE_ONLY','SEARCH_SUPPORTED','SEARCH_LIMITED','SEARCH_CONFLICT',
    'SEARCH_UNAVAILABLE','SEARCH_DECLINED','SEARCH_CANCELLED','EVIDENCE_INSUFFICIENT']) {
    assert.equal(isWebAnswerEndState(state),true);
  }
  for(const state of ['COMPLETED','toString','',null,{},'SEARCH_PENDING']) {
    assert.equal(isWebAnswerEndState(state),false);
  }
});

test('strict assessment rejects non-JSON trailing line and paragraph separators', () => {
  for (const suffix of ['\u2028','\u2029','\u000b','\u000c']) {
    assert.equal(parseKnowledgeAssessment(known+suffix),null);
  }
});

test('declared uncertainty cannot be presented as a verified answer even with no guard finding', () => {
  const result=pick(unsure,clear);
  assert.equal(result.offer,true);
  assert.equal(result.suppressClaim,true);
  assert.equal(result.networkAuthorized,false);
});

test('labelled synthetic offer corpus: false offers, missed offers and total', (t) => {
  const cases=[
    [known,clear,'ANSWER_ONLY',false],
    [known,verified,'ANSWER_ONLY',false],
    [known,unverified,'ANSWER_ONLY',true],
    [unsure,clear,'ANSWER_ONLY',true],
    [unsure,unverified,'ANSWER_ONLY',true],
    [unsure,verified,'ANSWER_ONLY',true],
    [known,{kind:'public_access_claim',evidence:'verified'},'ANSWER_ONLY',false],
    [known,{kind:'public_access_claim',evidence:'unverified'},'ANSWER_ONLY',true],
    [unsure,{kind:'private_access',evidence:'not_required'},'ANSWER_ONLY',false],
    [unsure,unverified,'ACTION',false],
    [unsure,clear,'CLARIFY',false],
    [null,clear,'ANSWER_ONLY',false]
  ];
  let offers=0, falseOffers=0, missedOffers=0;
  for(const [assessment,claim,disposition,expected] of cases){
    const result=pick(assessment,claim,disposition);
    if(result.offer) offers++;
    if(result.offer&&!expected) falseOffers++;
    if(!result.offer&&expected) missedOffers++;
    assert.equal(result.networkAuthorized,false);
  }
  assert.equal(offers,5);
  assert.equal(falseOffers,0);
  assert.equal(missedOffers,0);
  t.diagnostic(`synthetic decisions: offers=${offers}/${cases.length}; false=${falseOffers}; missed=${missedOffers}`);
});
