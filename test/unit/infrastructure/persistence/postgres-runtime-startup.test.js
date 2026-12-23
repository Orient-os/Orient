'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Pool} = require('pg');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const {MIGRATIONS} = require('../../../../src/infrastructure/persistence/postgres/postgres-database');
const current = MIGRATIONS.map(m => m.version);

for (const [label, versions, expected] of [
  ['current', current, null],
  ['missing', null, 'PERSISTENCE_SCHEMA_NOT_INITIALIZED'],
  ['empty', [], 'PERSISTENCE_SCHEMA_NOT_INITIALIZED'],
  ['behind', current.slice(0,-1), 'PERSISTENCE_SCHEMA_BEHIND'],
  ['ahead', [...current, current.at(-1)+1], 'PERSISTENCE_SCHEMA_AHEAD'],
  ['hole', current.filter(v=>v!==2), 'PERSISTENCE_SCHEMA_HISTORY_INVALID']
]) {
  test('production persistence startup: '+label+' ledger, no DDL', async t => {
    const sql = [];
    const client = {
      async query(statement) {
        sql.push(statement);
        switch(statement) {
          case 'BEGIN READ ONLY':
          case 'SELECT pg_advisory_xact_lock_shared($1)':
          case "SET LOCAL lock_timeout = '5s'":
          case 'COMMIT':
          case 'ROLLBACK': return {rows:[]};
          case "SELECT to_regclass('public.schema_migrations') AS ledger":
            return {rows:[{ledger:versions===null?null:'schema_migrations'}]};
          case 'SELECT version FROM public.schema_migrations ORDER BY version':
            return {rows:versions.map(version=>({version}))};
          default: throw new Error('unexpected runtime statement');
        }
      },
      release(){sql.push('RELEASE');}
    };
    t.mock.method(Pool.prototype,'connect',async()=>client);
    const runtime=createPersistence({persistenceMode:'postgres',databaseUrl:'postgresql://orient_runtime_login@127.0.0.1/fixture',persistenceProfile:'local'});
    try {
      if(expected) await assert.rejects(runtime.initialize(), error=>{
        assert.equal(error.code,'PERSISTENCE_INITIALIZATION_FAILED');
        assert.equal(error.actual,expected);
        if(expected==='PERSISTENCE_SCHEMA_NOT_INITIALIZED'||expected==='PERSISTENCE_SCHEMA_BEHIND') assert.match(error.message,/npm run db:migrate.*migrator role/);
        return true;
      }); else await runtime.initialize();
      assert.deepEqual(sql,[
        'BEGIN READ ONLY',"SET LOCAL lock_timeout = '5s'",'SELECT pg_advisory_xact_lock_shared($1)',
        "SELECT to_regclass('public.schema_migrations') AS ledger",
        ...(versions===null?[]:['SELECT version FROM public.schema_migrations ORDER BY version']),
        expected?'ROLLBACK':'COMMIT','RELEASE'
      ]);
    } finally {await runtime.close();}
  });
}

test('runtime ledger permission denial reports an actionable least-privilege correction', async t => {
  const sql = [];
  const client = {
    async query(statement) {
      sql.push(statement);
      if (statement.includes('to_regclass')) return { rows: [{ledger: 'schema_migrations'}] };
      if (statement.startsWith('SELECT version FROM')) throw Object.assign(new Error('sensitive diagnostic'), { code: '42501' });
      return { rows: [] };
    },
    release() { sql.push('RELEASE'); }
  };
  t.mock.method(Pool.prototype, 'connect', async () => client);
  const runtime = createPersistence({ persistenceMode: 'postgres', databaseUrl: 'postgresql://orient_runtime_login@127.0.0.1/fixture' });
  try {
    await assert.rejects(runtime.initialize(), error => {
      assert.equal(error.code, 'PERSISTENCE_INITIALIZATION_FAILED');
      assert.equal(error.actual, '42501');
      assert.match(error.message, /PostgreSQL runtime read permission is missing.*npm run db:migrate/);
      assert.doesNotMatch(error.message, /sensitive diagnostic/);
      return true;
    });
    assert.deepEqual(sql.slice(-2), ['ROLLBACK', 'RELEASE']);
    assert.equal(sql.some(statement => /^(CREATE|GRANT|ALTER|DROP|INSERT|UPDATE|DELETE)\b/.test(statement)), false);
  } finally { await runtime.close(); }
});
