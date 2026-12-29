'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const old = path.resolve(__dirname, '../fixtures/backup582/sqlite-v2.cjs');
const next = path.resolve(__dirname, '../../src/infrastructure/persistence/sqlite/sqlite-database.js');
function run(moduleName, file, seed=false) {
  const script = `
    const DB = require(process.argv[1]);
    const db = new DB(process.argv[2]);
    try {
      if (process.argv[3] === 'true') {
        const snapshot = JSON.stringify({ tenantId:'local', userId:'owner', executionId:'trial', status:'running' });
        db.run('INSERT INTO checkpoints VALUES (?,?,?,?,?,?,?)',
          ['trial',1,'cp1','test',new Date().toISOString(),snapshot,require('node:crypto').createHash('sha256').update(snapshot).digest('hex')]);
      }
      console.log(JSON.stringify({version:db.query('SELECT MAX(version) AS v FROM schema_migrations')[0].v,
        checkpoint:db.query('SELECT * FROM checkpoints')[0]}));
    } finally { db.close(); }`;
  return JSON.parse(execFileSync(process.execPath,['--no-warnings','-e',script,moduleName,file,String(seed)],{stdio:'pipe'}));
}
function rollbackWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-rollback-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const source = fs.realpathSync(path.resolve(__dirname, '../..'));
  const relative = path.relative(source, fs.realpathSync(dir));
  assert.ok(path.isAbsolute(relative) || relative.startsWith('..' + path.sep),
    'rollback workspace must be outside the source tree');
  return dir;
}

test('upgrade on open, refuse downgrade, restore complete cold v2 copy', t=>{
  const dir = rollbackWorkspace(t);
  const live=path.join(dir,'live.db'), backup=path.join(dir,'before.db'), restored=path.join(dir,'restored.db');
  const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const copy=(from,to)=>{fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);assert.equal(digest(from),digest(to));};
  const before=run(old,live,true);
  assert.equal(before.version,2);
  assert.deepEqual(fs.readdirSync(dir),['live.db']);
  copy(live,backup);
  const original=digest(backup);
  const after=run(next,live);
  assert.equal(after.version,3);
  assert.deepEqual(after.checkpoint,{...before.checkpoint,resume_lease:null});
  const upgraded=digest(live);
  assert.throws(()=>run(old,live),e=>/SQLITE_SCHEMA_VERSION_UNSUPPORTED/.test(e.stderr.toString()));
  assert.equal(digest(live),upgraded);
  assert.deepEqual(fs.readdirSync(dir).sort(),['before.db','live.db']);
  assert.equal(digest(backup),original);
  copy(backup,restored);
  assert.deepEqual(run(old,restored),before);
  assert.deepEqual(run(next,live),after);
  t.diagnostic('2 -> 3, lease null, old refused without file changes, restored v2 checkpoint exact, v3 reopen exact');
});

test('interrupted migration rolls back the lease column and keeps v2 readable', t=>{
  const dir = rollbackWorkspace(t);
  const file=path.join(dir,'migration.db');
  const before=run(old,file,true);
  const DB=require(old);
  const db=new DB(file);
  try {
    db.exec("CREATE TRIGGER test_interrupt BEFORE INSERT ON schema_migrations WHEN NEW.version=3 BEGIN SELECT RAISE(ABORT,'test interruption'); END");
  } finally {db.close();}
  assert.throws(()=>run(next,file),e=>e.stderr.toString().includes('test interruption'));
  assert.deepEqual(run(old,file),before);
  const reopened=new DB(file);
  try {
    assert.ok(!reopened.query('PRAGMA table_info(checkpoints)').some(c=>c.name==='resume_lease'));
    reopened.exec('DROP TRIGGER test_interrupt');
  } finally {reopened.close();}
  assert.deepEqual(run(next,file),{version:3,checkpoint:{...before.checkpoint,resume_lease:null}});
});

test('worker dies after ALTER and before v3 marker, then original schema reopens', t=>{
  const dir = rollbackWorkspace(t);
  const file=path.join(dir,'worker.db');
  const before=run(old,file,true);
  const worker = require('node:child_process').spawnSync(process.execPath,['--no-warnings','-e',`
    const Base=require(process.argv[1]);
    class Trial extends Base {
      run(sql,...args) {
        if(sql.includes('INSERT INTO schema_migrations') && sql.includes('VALUES (3,')) {
          if(!this.query('PRAGMA table_info(checkpoints)').some(c=>c.name==='resume_lease')) throw Error('no column');
          require('node:fs').writeSync(1,'ALTER observed');
          process.kill(process.pid,'SIGKILL');
        }
        return super.run(sql,...args);
      }
    }
    new Trial(process.argv[2]);
  `,next,file],{encoding:'utf8',timeout:15000});
  assert.ifError(worker.error);
  assert.equal(worker.signal,'SIGKILL');
  assert.equal(worker.stdout,'ALTER observed');
  assert.deepEqual(run(old,file),before);
  assert.deepEqual(run(next,file),{version:3,checkpoint:{...before.checkpoint,resume_lease:null}});
});
