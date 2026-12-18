'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');
const JsonAccessAuditRepository=require('../../../../src/infrastructure/security/json-access-audit.repository');
test('activity metrics count explicit authentication outcomes and server errors only in requested window',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'orient-owner-activity-'));t.after(()=>fs.rm(dir,{recursive:true}));const repo=new JsonAccessAuditRepository(path.join(dir,'activity.jsonl'));const now=Date.parse('2026-12-18T12:00:00.000Z');
 await repo.recordAuthenticationOutcome('user_login_success',now-1000);await repo.recordAuthenticationOutcome('user_login_failed',now-2000);await repo.recordAuthenticationOutcome('owner_login_success',now-3000);await repo.recordAuthenticationOutcome('user_login_failed',now-25*60*60*1000);
 await repo.recordServerError(now-4000);
 await repo.record({schemaVersion:1,eventId:'ordinary-http-failure',requestId:'r2',timestamp:new Date(now-5000).toISOString(),sourceIp:'unknown',method:'GET',route:'/_unmatched',statusCode:404,userAgent:'',durationMs:1,authenticationOutcome:'not_evaluated'});
 assert.deepEqual(await repo.getMetricsSnapshot({since:new Date(now-86400000).toISOString(),until:new Date(now).toISOString()}),{successfulLogins:2,failedLogins:1,serverErrors:1});
 const raw=await fs.readFile(path.join(dir,'activity.jsonl'),'utf8');assert.doesNotMatch(raw,/password|token|PRIVATE_ACCOUNT|email|username/i);
 const recent=await repo.listRecent(20);const authEvents=recent.filter(event=>event.route==='/authentication');
 assert.deepEqual(authEvents.map(event=>event.authenticationOutcome),['user_login_failed','owner_login_success','user_login_failed','user_login_success']);
 assert.ok(recent.every(event=>!Object.hasOwn(event,'userId')&&!Object.hasOwn(event,'email')&&!Object.hasOwn(event,'username')));
});
test('activity metrics reject invalid windows and unknown authentication outcome names',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'orient-owner-activity-invalid-'));t.after(()=>fs.rm(dir,{recursive:true}));const repo=new JsonAccessAuditRepository(path.join(dir,'activity.jsonl'));
 await assert.rejects(repo.getMetricsSnapshot({since:'bad',until:new Date().toISOString()}));await assert.rejects(repo.recordAuthenticationOutcome('login_failed_with_email'));
});
