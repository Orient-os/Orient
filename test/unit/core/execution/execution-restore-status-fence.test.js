'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ExecutionContext = require('../../../../src/core/execution/execution-context');
const makeSnapshot=()=>new ExecutionContext({requestId:'test-review-fence',input:'synthetic local fixture'}).snapshot();

test('inactive execution reader rejects unsupported or future-state snapshots before restoring a context',()=>{
  for(const status of ['needs_review','future_status',true,0,'',null]) {
    const snapshot=makeSnapshot(); snapshot.status=status;
    assert.throws(()=>ExecutionContext.restore(snapshot),{code:'EXECUTION_RESTORE_STATUS_UNSUPPORTED'});
  }
});
test('unsupported goal status refuses restore rather than changing the state silently',()=>{
  for(const status of ['needs_review','future_status',null,0,'']) {
    const snapshot=makeSnapshot(); snapshot.goal.status=status;
    assert.throws(()=>ExecutionContext.restore(snapshot),{code:'EXECUTION_RESTORE_STATUS_UNSUPPORTED'});
  }
});
test('absent historical status keeps documented created fallback and supported current snapshots round-trip',()=>{
  const legacy=makeSnapshot(); delete legacy.status; delete legacy.goal.status;
  const restored=ExecutionContext.restore(legacy);
  assert.equal(restored.status,'created'); assert.equal(restored.goal.status,'created');
  for(const outcome of ['created','running','completed','failed','cancelled']) {
    const context=new ExecutionContext({requestId:`test-${outcome}`,input:'fixture'});
    if(outcome!=='created') context.start();
    if(outcome==='completed') context.complete();
    if(outcome==='failed') context.fail(new Error('synthetic'));
    if(outcome==='cancelled') context.cancel('synthetic');
    const result=ExecutionContext.restore(context.snapshot());
    assert.equal(result.status,outcome);
    assert.equal(result.goal.status,context.goal.status);
  }
});
