import unittest, tempfile, sqlite3, os, subprocess, hashlib, pathlib, sys

class Cold(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory(dir=os.getcwd())
        self.addCleanup(t.cleanup)
        self.d=pathlib.Path(t.name)
        self.src=self.d/'live.db'
        self.dst=self.d/'copy.db'
        subprocess.run(['node','--no-warnings','-e',"""
        const DB=require('./test/fixtures/backup582/sqlite-v2.cjs')
        const db=new DB(process.argv[1])
        const data=JSON.stringify({executionId:'e',status:'running'})
        db.run('INSERT INTO executions VALUES (?,?,?)',['e',data,'now'])
        db.run('INSERT INTO checkpoints VALUES (?,?,?,?,?,?,?)',['e',1,'cp','trial','now',data,require('crypto').createHash('sha256').update(data).digest('hex')])
        db.close()
        """,str(self.src)],check=True)
    def call(self, mode='backup', args=(), fault=None):
        flags=['-c',fault,'scripts/cold582.py'] if fault else ['scripts/cold582.py']
        return subprocess.run([sys.executable,*flags,mode,self.src,self.dst,*args],capture_output=True)
    def denied(self,**kw):
        p=self.call(**kw)
        self.assertNotEqual(p.returncode,0)
        self.assertNotIn(b'VERIFIED',p.stdout)
        self.assertFalse(self.dst.exists())
    def test_roundtrip(self):
        checksum=hashlib.sha256(self.src.read_bytes()).hexdigest()
        self.assertEqual(self.call().returncode,0)
        self.assertNotEqual(self.call().returncode,0)
        original=self.src.read_bytes()
        self.src,self.dst=self.dst,self.d/'restore.db'
        self.denied(mode='restore',args=('0'*64,))
        self.assertEqual(self.call('restore',(checksum,)).returncode,0)
        self.assertEqual(self.dst.read_bytes(),original)
        self.assertEqual(self.dst.stat().st_mode & 0o777,0o600)
    def test_invalid_database(self):
        self.src.write_bytes(b'invalid database'*100)
        self.assertEqual(self.call().stderr.strip(),b'Invalid or unreadable SQLite database')
        self.assertFalse(self.dst.exists())
    def test_link_collision(self):
        p=self.call(fault="""import os,runpy,sys
def compete(a,b):
    b.write_bytes(b'other')
    raise FileExistsError()
os.link=compete
sys.argv.pop(0)
runpy.run_path(sys.argv[0],run_name='__main__')""")
        self.assertEqual(p.stderr.strip(),b'Destination exists')
        self.assertEqual(self.dst.read_bytes(),b'other')
    def test_partial(self):
        p=self.call(fault="""import shutil,runpy,sys
def broken(src,dst):
    dst.write(src.read(32))
    raise OSError('test disk full')
shutil.copyfileobj=broken
sys.argv.pop(0)
runpy.run_path(sys.argv[0],run_name='__main__')""")
        self.assertEqual(p.stderr.strip(),b'Copy or sync failed')
        self.assertFalse(self.dst.exists())
    def test_bad_checkpoint(self):
        db=sqlite3.connect(self.src)
        db.execute("UPDATE checkpoints SET snapshot_sha256='broken'")
        db.commit()
        db.close()
        self.denied()
    def test_sidecar_target(self):
        self.dst=pathlib.Path(str(self.src)+'-wal')
        self.denied()
    def test_sidecars(self):
        for base in [self.src,self.dst]:
            for suffix in ['-wal','-journal','-shm']:
                p=pathlib.Path(str(base)+suffix)
                p.touch()
                self.denied()
                p.unlink()
    def test_hardlink(self):
        os.link(self.src,self.d/'other.db')
        self.denied()
    def test_permissions(self):
        self.src.chmod(0o644)
        self.denied()
    def test_bad_schema(self):
        db=sqlite3.connect(self.src)
        db.execute("ALTER TABLE events DROP COLUMN payload")
        db.commit()
        db.close()
        self.denied()
    def test_racing_publishers(self):
        processes=[subprocess.Popen([sys.executable,'scripts/cold582.py','backup',self.src,self.dst],stdout=subprocess.PIPE,stderr=subprocess.PIPE) for _ in range(4)]
        outputs=[p.communicate(timeout=20) for p in processes]
        self.assertEqual(sum(p.returncode==0 for p in processes),1)
        self.assertEqual(sum(b'VERIFIED' in out for out,err in outputs),1)
        self.assertEqual(self.dst.read_bytes(),self.src.read_bytes())
    def test_restore_fsync_failure(self):
        checksum=hashlib.sha256(self.src.read_bytes()).hexdigest()
        self.denied(mode='restore',args=(checksum,),fault="""import runpy,sys,os
def fail(fd):
    raise OSError('test fsync failed')
os.fsync=fail
sys.argv.pop(0)
runpy.run_path(sys.argv[0],run_name='__main__')""")
        self.assertEqual([self.src],list(self.d.iterdir()))
    def test_restore_before_and_after_upgrade(self):
        before=self.src.read_bytes()
        checksum=hashlib.sha256(before).hexdigest()
        self.assertEqual(self.call().returncode,0)
        def check(f,v):
            subprocess.run(['node','--no-warnings','-e',"""
const assert=require('node:assert/strict')
const version=Number(process.argv[2])
const DB=require(version===3?'./src/infrastructure/persistence/sqlite/sqlite-database.js':'./test/fixtures/backup582/sqlite-v2.cjs')
const db=new DB(process.argv[1])
assert.equal(db.query('SELECT MAX(version) AS v FROM schema_migrations')[0].v,version)
assert.equal(db.query('SELECT * FROM checkpoints')[0].checkpoint_id,'cp')
db.close()
""",f,str(v)],check=True)
        check(self.src,3)
        upgraded=self.src
        self.src,self.dst=self.dst,self.d/'restore.db'
        self.assertEqual(self.call('restore',(checksum,)).returncode,0)
        self.assertEqual(self.dst.read_bytes(),before)
        check(self.dst,2)
        check(upgraded,3)
        self.assertEqual(self.src.read_bytes(),before)
if __name__=='__main__':unittest.main()
