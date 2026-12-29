'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createRoutes = require('../../../../src/interfaces/http/routes/agent.routes');
const Runtime = require('../../../../src/core/runtime/orient-runtime');
const AppError = require('../../../../src/core/errors/AppError');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

const owner = createPersistencePrincipal({tenantId:'tenant',userId:'owner',role:'owner',sessionId:'session'});
const ordinary = createPersistencePrincipal({tenantId:'tenant',userId:'user',role:'user',sessionId:'session'});
const ref='a'.repeat(64);
const classification={kind:'rolled_back',receiptRef:ref};
const id='execution-fixture-1';
const fixture={executionId:id,status:'failed',projectOutcome:{...classification,rawReceipt:'/SECRET/path'}};
function res() {return {writeHead(status,headers){this.status=status;this.headers=headers;},end(body){this.body=JSON.parse(body);}};}
function failure(){return Object.assign(new AppError('SECRET raw error',409,'PROJECT_EXECUTION_ROLLED_BACK'),{executionId:id,projectOutcome:classification});}

test('typed resume failure returns safe 409 only after matching durable owner failure',async()=>{
 const routes=createRoutes({resumeExecution:async()=>{throw failure();},getExecutionStatus:async(got,opts)=>{assert.equal(got,id);assert.equal(opts.persistencePrincipal,owner); return fixture;}});
 const r=res();await routes.resume({},r,id,{},null,owner);
 assert.equal(r.status,409);
 assert.deepEqual(r.body,{ok:false,code:'PROJECT_EXECUTION_ROLLED_BACK',message:'Project verification failed and changes were rolled back.',retryable:false,task:{id,status:'failed',projectOutcome:classification}});
 assert.doesNotMatch(JSON.stringify(r.body),/SECRET/);
});

test('typed failure without matching durable failure returns safe non-confirmation',async()=>{
 const routes=createRoutes({resumeExecution:async()=>{throw failure();},getExecutionStatus:async()=>({executionId:id,status:'running'})});
 const r=res();await routes.resume({},r,id,{},null,owner);
 assert.equal(r.status,503);
 assert.equal(r.body.retryable,false);
 assert.equal(r.body.task,undefined);
 assert.doesNotMatch(JSON.stringify(r.body),/SECRET/);
});

test('safe owner-only failed task list/detail and response, with no final answer',async()=>{
 const routes=createRoutes({getExecutionStatus:async()=>fixture,listExecutionSummaries:async()=>({executions:[fixture],limit:20,offset:0,total:1}),getExecutionEvents:async()=>[],getExecutionApprovals:async()=>[],getFinalAnswer:async()=>{throw new Error('must never generate answer');}});
 for(const principal of [owner,ordinary]){
  const detail=res(),list=res(),reply=res();
  await routes.task({},detail,id,principal);
  await routes.tasks({url:'/api/v1/tasks'},list,principal);
  await routes.taskResponse({},reply,id,principal);
  assert.deepEqual(detail.body.task.projectOutcome,principal===owner?classification:undefined);
  assert.deepEqual(list.body.items[0].projectOutcome,principal===owner?classification:undefined);
  assert.deepEqual(reply.body.task.projectOutcome,principal===owner?classification:undefined);
  if(principal===owner) assert.deepEqual(reply.body.assistant,{text:null,status:'unavailable'});
  assert.doesNotMatch(JSON.stringify([detail.body,list.body,reply.body]),/SECRET/);
 }
});

test('runtime durable status and list do not infer classification from history or raw results',async()=>{
 const record={executionId:id,status:'failed',metadata:{projectOutcome:{...classification,workspace:'/SECRET'}},result:{projectOutcome:{kind:'unknown'}}};
 const historical={executionId:'historical',status:'completed',metadata:{},result:{status:'failed',rollback:{rolledBack:true}}};
 const runtime={tenantId:'tenant',persistence:{executions:{findById:async got=>got===id?record:historical,findAll:async()=>[record,historical]}}};
 for(const principal of [owner,ordinary]){
 const options={persistencePrincipal:principal};
 let status=await Runtime.prototype.getExecutionStatus.call(runtime,id,options);
 assert.deepEqual(status.projectOutcome,principal===owner?classification:undefined);
 let list=await Runtime.prototype.listExecutionSummaries.call(runtime,options);
 assert.deepEqual(list.executions.find(x=>x.executionId===id).projectOutcome,principal===owner?classification:undefined);
 assert.equal(list.executions.find(x=>x.executionId==='historical').projectOutcome,undefined);
 }
});

test('direct execution unknown failure and terminal replay omit private content and never invent a receipt',async()=>{
 const unknown = {kind:'unknown',receiptRef:ref};
 const error = Object.assign(new AppError('SECRET raw error',409,'PROJECT_EXECUTION_OUTCOME_UNKNOWN'),{executionId:id,projectOutcome:unknown});
 const routes=createRoutes({execute:async()=>{throw error;},getExecutionStatus:async()=>({executionId:id,status:'failed',projectOutcome:unknown}),resumeExecution:async()=>({resumed:false,reason:'execution_already_terminal',execution:{executionId:id,status:'failed',metadata:{projectOutcome:unknown},result:{private:'SECRET'}}})});
 const direct=res();await routes.execute({headers:{'content-type':'application/json'}},direct,JSON.stringify({input:'fixture'}),null,owner);
 assert.equal(direct.status,409);
 assert.deepEqual(direct.body.task.projectOutcome,{kind:'unknown'});
 assert.equal(direct.body.retryable,false);
 const replay=res();await routes.resume({},replay,id,{},null,owner);
 assert.equal(replay.status,200);
 assert.deepEqual(replay.body,{resumed:false,reason:'execution_already_terminal',execution:{executionId:id,status:'failed',projectOutcome:{kind:'unknown'}}});
 assert.doesNotMatch(JSON.stringify([direct.body,replay.body]),/SECRET/);
});

test('invalid receipt references and unissued owner claims are never presented',async()=>{
 const routes=createRoutes({getExecutionStatus:async()=>({executionId:id,status:'failed',projectOutcome:{kind:'rolled_back',receiptRef:'/SECRET'}})});
 const invalid=res();await routes.task({},invalid,id,owner);
 assert.deepEqual(invalid.body.task.projectOutcome,{kind:'rolled_back'});
 const unissued=res();await routes.task({},unissued,id,{role:'owner'});
 assert.equal(unissued.body.task.projectOutcome,undefined);
});

test('admitted project failure settles original creation reservation; replay cannot redispatch', async()=>{
 const AgentService=require('../../../../src/application/agent/agent.service');
 const records=new Map(),executions=new Map();
 let calls=0;
 const runtime={tenantId:'tenant',userId:'owner',persistence:{
  idempotency:{
   findByKey:async key=>records.get(key),
   begin:async args=>{const key=args.operationId;const existing=records.get(key);if(existing)return {created:false,key,record:existing};const record={...args,status:'running'};records.set(key,record);return {created:true,key,record};},
   complete:async(key,result)=>{const record=records.get(key);record.status='completed';record.result=result;return record;},
   fail:async()=>{assert.fail('must not mark admitted reservation as rejected');}
  },
  executions:{findById:async executionId=>executions.get(executionId)}
 },execute:async(_goal,opts)=>{
  calls++;
  executions.set(opts.executionId,{executionId:opts.executionId,status:'failed',tenantId:'tenant',userId:'owner',metadata:{projectOutcome:classification}});
  throw Object.assign(new AppError('SECRET raw',409,'PROJECT_EXECUTION_ROLLED_BACK'),{executionId:opts.executionId,projectOutcome:classification});
 }};
 const service=new AgentService(runtime);
 const args={goal:'synthetic goal',idempotencyKey:['fixture', 'request', '1'].join('-'),persistencePrincipal:owner};
 const accepted=await service.createTask(args);
 const replay=await service.createTask(args);
 assert.equal(calls,1);
 assert.equal(accepted.replayed,false);
 assert.equal(replay.replayed,true);
 assert.equal(accepted.task.status,'failed');
 assert.deepEqual(accepted.task.projectOutcome,classification);
 assert.deepEqual(replay.task,accepted.task);
 assert.equal(records.values().next().value.status,'completed');
 assert.equal(records.values().next().value.executionId,accepted.task.id);
 assert.doesNotMatch(JSON.stringify([accepted,replay]),/SECRET/);
});

test('personal task projection preserves exact minimal status fields and stale session refusal',async()=>{
 const updatedAt='2026-12-26T00:00:00.000Z';
 const record={executionId:id,tenantId:'tenant',userId:'user',status:'failed',updatedAt,
  metadata:{projectOutcome:{...classification,rawReceipt:'/SECRET/path'}}};
 const runtime={tenantId:'tenant',persistence:{executions:{findAll:async()=>[record]}}};
 const status=await Runtime.prototype.listExecutionSummaries.call(runtime,{persistencePrincipal:ordinary,personalStatus:true});
 assert.deepEqual(status.executions,[{executionId:id,status:'failed',updatedAt}]);
 const routes=createRoutes({listExecutionSummaries:async opts=>{
  assert.equal(opts.personalStatus,true);assert.equal(opts.persistencePrincipal,ordinary);
  return { ...status, executions:[{...status.executions[0],projectOutcome:classification,rawReceipt:'/SECRET/path'}] };
 }});
 const current=res(),stale=res();
 await routes.tasks({url:'/user/chat/tasks'},current,ordinary,{current:()=>true});
 assert.equal(current.status,200);
 assert.deepEqual(current.body.items,[{id,status:'failed',updatedAt}]);
 await routes.tasks({url:'/user/chat/tasks'},stale,ordinary,{current:()=>false});
 assert.equal(stale.status,401);
 assert.deepEqual(stale.body,{code:'USER_AUTH_REQUIRED'});
});

for (const reason of ['outcome_unknown', 'reconciliation_conflict']) {
  test('owner task detail exposes only bounded review for ' + reason, async () => {
    const projectReview = { version: 1, status: 'needs_review', reason, retryable: false };
    const record = { executionId: id, status: 'running', steps: [{
      tool: 'project.execute_change', status: 'running', projectReservationId: 'SECRET', projectReview
    }] };
    const runtime = { tenantId: 'tenant', persistence: { executions: { findById: async () => record } } };
    const routes = createRoutes({ getExecutionStatus: Runtime.prototype.getExecutionStatus.bind(runtime) });
    for (const principal of [owner, ordinary, null]) {
      const response = res();
      await routes.task({}, response, id, principal);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.task.review, principal === owner ? { reason, retryable: false } : undefined);
      assert.equal(response.body.task.projectOutcome, undefined);
      assert.doesNotMatch(JSON.stringify(response.body), /SECRET/);
    }
  });
}

test('reopened project review stops resume before a lease, reconciliation or dispatch', async () => {
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const Coordinator = require('../../../../src/core/runtime/request-execution-coordinator');
  const context = new ExecutionContext({ executionId: id, requestId: 'request', input: 'project',
    tenantId: 'tenant', userId: 'owner' });
  context.start();
  context.setPlan({ intent: 'project.execute_change', steps: [{ step: 1, tool: 'project.execute_change', input: {} }] });
  context.steps.push({ step: 1, tool: 'project.execute_change', status: 'running',
    projectReservationId: 'private', projectReview: { version: 1, status: 'needs_review',
      reason: 'outcome_unknown', retryable: false } });
  const saved = JSON.stringify(context.snapshot());
  let leases = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const coordinator = new Coordinator({
      agentOrchestrator: {}, agentExecutionCoordinator: {}, recoveryCoordinator: {},
      tenantId: 'tenant', quotaService: { assertTenant() {}, assertInputSize() {} },
      persistence: {
        executions: { findById: async () => JSON.parse(saved) },
        checkpoints: {
          findLatest: async () => ({ snapshot: JSON.parse(saved) }),
          acquireResumeLease: async () => { leases++; throw Error('unexpected lease'); }
        }
      }
    });
    const routes = createRoutes({ resumeExecution: (executionId, options, session, persistencePrincipal) =>
      coordinator.resume(executionId, { persistencePrincipal }) });
    const response = res();
    await routes.resume({}, response, id, {}, null, owner);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
    assert.equal(response.body.retryable, false);
    assert.equal(response.body.task, undefined);
    assert.equal(leases, 0);
  }
});
