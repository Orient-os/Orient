import test_cold582 as base
import sqlite3, hashlib, unittest, json

class Links(unittest.TestCase):
    setUp = base.Cold.setUp
    call = base.Cold.call
    def seed(self, change=None):
        db=sqlite3.connect(self.src)
        with db:
            db.executescript("""
            UPDATE executions SET payload='{"executionId":"e","tenantId":"local","userId":"u"}';
            INSERT INTO events VALUES ('evt','e',NULL,'done','now','{"id":"evt","executionId":"e","data":{"tenantId":"local","userId":"u"}}','local',NULL,NULL);
            INSERT INTO events VALUES ('global',NULL,NULL,'mission','now','{"id":"global","executionId":null,"aggregateId":"a"}','local','a',1);
            INSERT INTO idempotency VALUES ('key','{"key":"key","executionId":"e","status":"running","tenantId":"local"}','running','now');
            INSERT INTO approvals VALUES ('a','e',1,1,'tool','cap','{}','now','later',0,NULL,'{"tenantId":"local"}');
            INSERT INTO workflows VALUES ('w','local','active','now','{"workflowId":"w","state":"active","tenantId":"local"}');
            INSERT INTO workflow_leases VALUES ('w','l','worker','now','later','{"workflowId":"w","leaseId":"l","workerId":"worker","metadata":{"tenantId":"local"}}');
            INSERT INTO memory_audit VALUES ('audit','local',NULL,'deleted',NULL,'now','{"id":"audit","memoryId":"deleted","tenantId":"local"}');
            """)
            snap='{"executionId":"e","tenantId":"local","userId":"u"}'
            db.execute('UPDATE checkpoints SET snapshot=?,snapshot_sha256=?',(snap,hashlib.sha256(snap.encode()).hexdigest()))
            if change: db.execute(change)
        db.close()
    def test_valid(self):
        self.seed()
        p=self.call()
        self.assertEqual(p.returncode,0,p.stderr)
        self.src,self.dst=self.dst,self.d/'restored.db'
        self.assertEqual(self.call('restore',(hashlib.sha256(self.src.read_bytes()).hexdigest(),)).returncode,0)
    def reject(self,sql):
        self.seed(sql)
        sha=hashlib.sha256(self.src.read_bytes()).hexdigest()
        for mode,args in [('backup',()),('restore',(sha,))]:
            with self.subTest(mode=mode):
                self.dst=self.d/(mode+'.db')
                p=self.call(mode,args)
                self.assertNotEqual(p.returncode,0)
                self.assertNotIn(b'VERIFIED',p.stdout)
                self.assertNotIn(b'Traceback',p.stderr)
                self.assertFalse(self.dst.exists())
                self.assertEqual(sha,hashlib.sha256(self.src.read_bytes()).hexdigest())
    def test_after_publish(self):
        self.seed()
        before=self.src.read_bytes()
        result=self.call(fault="""import os,runpy,sys,stat
original=os.fsync
def fail(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode): raise OSError('test')
    original(fd)
os.fsync=fail
sys.argv.pop(0)
runpy.run_path(sys.argv[0],run_name='__main__')""")
        self.assertNotEqual(result.returncode,0)
        self.assertIn(b'Published but unconfirmed',result.stderr)
        self.assertNotIn(b'VERIFIED',result.stdout)
        self.assertEqual(self.src.read_bytes(),before)
        self.assertEqual(self.dst.read_bytes(),before)
        self.assertNotEqual(self.call().returncode,0)
    def test_deleted_execution(self):
        self.seed("DELETE FROM executions")
        for mode,args in [('backup',()),('restore',(hashlib.sha256(self.src.read_bytes()).hexdigest(),))]:
            p=self.call(mode,args)
            self.assertNotEqual(p.returncode,0)
            self.assertIn(b'Orphaned records: checkpoints -> executions',p.stderr)
            self.assertFalse(self.dst.exists())

    def wrapped(self, outer, inner, valid):
        db=sqlite3.connect(self.src)
        db.execute('UPDATE executions SET payload=?',(json.dumps({'executionId':'e','tenantId':'tenant-a','userId':'u'}),))
        raw=json.dumps({'executionId':'e','reason':'test','snapshot':inner,**outer},separators=(',',':'))
        db.execute('UPDATE checkpoints SET snapshot=?,snapshot_sha256=?',(raw,hashlib.sha256(raw.encode()).hexdigest()))
        db.commit()
        db.close()
        for mode,args in [('backup',()),('restore',(hashlib.sha256(self.src.read_bytes()).hexdigest(),))]:
            self.dst=self.d/(mode+'.db')
            p=self.call(mode,args)
            self.assertEqual(p.returncode==0,valid,p.stderr)
            self.assertEqual(self.dst.exists(),valid)

    def test_wrapped(self):
        self.wrapped({},dict(executionId='e',metadata=dict(tenantId='tenant-a',userId='u')),True)
    def test_cross_wrapper(self):
        self.wrapped(dict(tenantId='tenant-a',userId='u'),dict(executionId='e',tenantId='other'),False)
    def test_cross_user(self):
        self.wrapped(dict(tenantId='tenant-a',userId='u'),dict(executionId='e',userId='other'),False)
    def test_cross_execution(self):
        self.wrapped(dict(tenantId='tenant-a',userId='u'),dict(executionId='foreign'),False)

    def test_missing_approval_tenant(self):
        self.seed()
        db=sqlite3.connect(self.src)
        with db:
            db.execute("""INSERT INTO executions VALUES ('other','{"executionId":"other","tenantId":"t2","userId":"u"}','now')""")
            db.execute("""UPDATE approvals SET execution_id='other',metadata='{}'""")
        db.close()
        for mode,args in [('backup',()),('restore',(hashlib.sha256(self.src.read_bytes()).hexdigest(),))]:
            self.dst=self.d/(mode+'.db')
            p=self.call(mode,args)
            self.assertEqual(p.returncode,0,p.stderr)
            self.assertIn(b'approval tenant absent: 1',p.stderr)
            self.assertEqual(self.src.read_bytes(),self.dst.read_bytes())
    def counter(self, rows, expected):
        db = sqlite3.connect(self.src)
        with db:
            for i, (tenant, meta, scope) in enumerate(rows):
                key = 'p' + str(i)
                payload = json.dumps(dict(executionId=key, tenantId=tenant))
                db.execute("INSERT INTO executions VALUES (?,?,'now')", (key, payload))
                db.execute("INSERT INTO approvals VALUES (?,?,1,1,'tool','cap',?,'now','later',0,NULL,?)",
                           ('a'+str(i), key, json.dumps(scope), json.dumps(meta)))
        db.close()
        original = self.src.read_bytes()
        sha = hashlib.sha256(original).hexdigest()
        for mode, args in [('backup', ()), ('restore', (sha,))]:
            with self.subTest(mode=mode):
                self.dst = self.d/(mode+'.db')
                result = self.call(mode, args)
                self.assertEqual(self.src.read_bytes(), original)
                if expected is None:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn(b'VERIFIED', result.stdout)
                    self.assertFalse(self.dst.exists())
                    self.assertIn(b'Inconsistent SQLite record links', result.stderr)
                    continue
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.dst.read_bytes(), original)
                self.assertIn(b'VERIFIED', result.stdout)
                warning = f'Warning: approval tenant absent: {expected}. Parent link only. Review before resuming.\n'
                self.assertEqual(result.stderr, warning.encode() if expected else b'')

    def test_counter_local(self):
        self.counter([('local', {}, {})], 0)

    def test_counter_scope(self):
        self.counter([('t2', {}, {'tenantId':'t2'})], 0)

    def test_counter_metadata(self):
        self.counter([('t2', {'tenantId':'t2'}, {})], 0)

    def test_counter_both(self):
        self.counter([('t2', {'tenantId':'t2'}, {'tenantId':'t2'})], 0)

    def test_counter_repeated_tenant(self):
        self.counter([('t2', {}, {}), ('t2', {}, {})], 2)

    def test_counter_local_orphan(self):
        self.seed("UPDATE approvals SET metadata='{}', execution_id='gone'")
        for mode,args in [('backup',()),('restore',(hashlib.sha256(self.src.read_bytes()).hexdigest(),))]:
            p=self.call(mode,args)
            self.assertNotEqual(p.returncode,0)
            self.assertIn(b'Orphaned records: approvals -> executions',p.stderr)
            self.assertFalse(self.dst.exists())

    def test_counter_mixed(self):
        explicit = {'tenantId':'t2'}
        self.counter([('local', {}, {}), ('t2', explicit, {}), ('t2', {}, explicit),
                      ('t2', explicit, explicit), ('t2', {}, {'metadata':explicit}),
                      ('t2', {'metadata':explicit}, {}), ('t2', {}, {}), ('t3', {}, {})], 2)

    def test_counter_local_conflict(self):
        self.counter([('local', {'tenantId':'local'}, {'tenantId':'other'})], None)

    def test_counter_scope_null(self):
        self.counter([('t2', {'tenantId':'t2'}, {'tenantId':None})], None)

    def test_counter_metadata_conflict(self):
        self.counter([('t2', {'tenantId':'other'}, {'tenantId':'t2'})], None)

for name,sql in {
    'approval_explicit_null':"""UPDATE approvals SET metadata='{"tenantId":null}'""",
    'approval_scope_conflict':"""UPDATE approvals SET scope='{"tenantId":"other"}'""",
    'conflicting_checkpoint_owner':"UPDATE executions SET payload=json_set(payload,'$.metadata.userId','v')",
    'event_tenant_column':"UPDATE events SET tenant_id='other' WHERE event_id='evt'",
    'event_payload_id':"UPDATE events SET payload=json_set(payload,'$.id','wrong') WHERE event_id='evt'",
    'foreign_approval_user':"UPDATE approvals SET metadata=json_set(metadata,'$.userId','other')",
    'foreign_approval_execution':"UPDATE approvals SET metadata=json_set(metadata,'$.executionId','other')",
    'reservation_key':"UPDATE idempotency SET key='wrong'",
    'reservation_operation':"UPDATE idempotency SET payload=json_set(payload,'$.operationId','wrong')",
    'workflow_state':"UPDATE workflows SET state='other'",
    'lease_worker':"UPDATE workflow_leases SET worker_id='other'",
    'memory_audit_identity':"UPDATE memory_audit SET memory_id='other'",
    'memory_key':"""INSERT INTO memories VALUES ('m','local','personal','active','note',NULL,'text','{"id":"other","scope":"personal","tenantId":"local"}')""",
    'nested_event':"UPDATE events SET payload=json_set(payload,'$.data.executionId','other') WHERE event_id='evt'",
    'memory_scope':"""INSERT INTO memories VALUES ('deleted','foreign','private','active','note',NULL,'text','{"id":"deleted","scope":"private","tenantId":"foreign"}')""",
    'wf_alias':"UPDATE workflows SET payload=json_set(payload,'$.workflowId','other')",
    'duplicate':"""UPDATE executions SET payload='{"executionId":"other","executionId":"e","userId":"u"}'""",
    'event_orphan':"UPDATE events SET execution_id='gone',payload=json_set(payload,'$.executionId','gone') WHERE event_id='evt'",
    'checkpoint_orphan':"DELETE FROM executions",
    'approval_orphan':"UPDATE approvals SET execution_id='gone'",
    'reservation_orphan':"UPDATE idempotency SET payload=json_set(payload,'$.executionId','gone')",
    'lease_orphan':"DELETE FROM workflows",
    'event_key':"UPDATE events SET execution_id=NULL WHERE event_id='evt'",
    'event_owner':"UPDATE events SET payload=json_set(payload,'$.data.userId','other') WHERE event_id='evt'",
    'approval_tenant':"UPDATE approvals SET metadata=json_set(metadata,'$.tenantId','other')",
    'reservation_tenant':"UPDATE idempotency SET payload=json_set(payload,'$.tenantId','other')",
    'lease_tenant':"UPDATE workflow_leases SET payload=json_set(payload,'$.metadata.tenantId','other')",
    'parent_alias':"UPDATE executions SET payload=json_set(payload,'$.metadata.userId','other')",
    'parent_key':"UPDATE executions SET payload=json_set(payload,'$.executionId','other')",
    'checkpoint_owner':"UPDATE executions SET payload=json_set(payload,'$.userId','other')",
    'lease_token':"UPDATE workflow_leases SET lease_id='other'",
    'status':"UPDATE idempotency SET status='completed'",
}.items():
    setattr(Links,'test_'+name,lambda self,q=sql:self.reject(q))
if __name__=='__main__':unittest.main()
