'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const OwnerMetricsService=require('../../../src/application/owner/owner-metrics.service');
const NOW=Date.parse('2026-12-18T12:00:00.000Z');
test('owner metrics reads only account and bounded server activity aggregates',async()=>{
 const calls=[];
 const service=new OwnerMetricsService({
  getAccountMetrics:async({now})=>{calls.push(['accounts',now]);return {registeredAccounts:8,newAccountsLast7Days:2,disabledAccounts:1};},
  getActivityMetrics:async({since,until})=>{calls.push(['activity',since,until]);return {successfulLogins:12,failedLogins:3,serverErrors:2};},now:()=>NOW});
 const snapshot=await service.getSnapshot();
 assert.deepEqual(snapshot.summary,{registeredAccounts:8,newAccountsLast7Days:2,disabledAccounts:1,successfulLogins:12,failedLogins:3,serverErrors:2});
 assert.deepEqual(calls,[['accounts','2026-12-18T12:00:00.000Z'],['activity','2026-12-17T12:00:00.000Z','2026-12-18T12:00:00.000Z']]);
 assert.deepEqual(snapshot.windows,{accountState:{asOf:'2026-12-18T12:00:00.000Z'},newAccounts:{since:'2026-12-11T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'},authentication:{since:'2026-12-17T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'},serverErrors:{since:'2026-12-17T12:00:00.000Z',until:'2026-12-18T12:00:00.000Z'}});
 assert.equal(Object.hasOwn(snapshot,'users'),false);
});
test('owner metrics rejects non-aggregate account fields',async()=>{
 const service=new OwnerMetricsService({getAccountMetrics:async()=>({registeredAccounts:2,newAccountsLast7Days:1,disabledAccounts:0,email:'PRIVATE_EMAIL_SENTINEL'}),getActivityMetrics:async()=>({successfulLogins:1,failedLogins:0,serverErrors:0}),now:()=>NOW});
 await assert.rejects(service.getSnapshot(),{code:'OWNER_METRICS_SOURCE_INVALID'});
});
test('owner metrics rejects extra sources under arbitrary keys without touching them', () => {
  const metricsReaders = {
    getAccountMetrics() { assert.fail('constructor must not read accounts'); },
    getActivityMetrics() { assert.fail('constructor must not read activity'); }
  };
  const runtimeStore = new Proxy({}, { get() { assert.fail('constructor must not touch the extra source'); } });
  const unexpectedOptions = [
    { ...metricsReaders, storage: runtimeStore },
    { ...metricsReaders, ['alternate' + 'Reader']: runtimeStore },
    { ...metricsReaders, [Symbol('unrelated')]: runtimeStore },
    Object.assign(Object.create({ inherited: runtimeStore }), metricsReaders),
    Object.defineProperty({ ...metricsReaders }, 'hidden', { value: runtimeStore })
  ];
  for (const options of unexpectedOptions) {
    assert.throws(() => new OwnerMetricsService(options), { code: 'OWNER_METRICS_SOURCE_UNEXPECTED' });
  }
});

test('owner metrics rejects source getters without calling them', () => {
  const options = {
    get getAccountMetrics() { assert.fail('constructor must not call a source getter'); },
    getActivityMetrics() {}
  };
  assert.throws(() => new OwnerMetricsService(options), { code: 'OWNER_METRICS_SOURCE_UNEXPECTED' });
});
