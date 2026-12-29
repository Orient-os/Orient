import json, tempfile, hashlib, os, pathlib, shutil, sqlite3, stat, sys

def require(ok, why):
    if not ok:
        raise SystemExit(why)

def sidecars(p):
    require(not p.name.lower().endswith(('-wal','-shm','-journal')), 'Reserved SQLite filename')
    for suffix in ('-wal','-shm','-journal'):
        require(not os.path.lexists(str(p) + suffix), 'Unresolved SQLite sidecar')

def cold(p):
    require(p.is_absolute() and p.resolve(strict=True) == p, 'Use a real absolute path')
    s = p.stat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1, 'Unexpected file identity')
    sidecars(p)
    if os.name == 'posix':
        require(s.st_uid == os.geteuid() and stat.S_IMODE(s.st_mode) == 0o600, 'Check file owner/mode')
        parent = p.parent.stat()
        require(parent.st_uid == os.geteuid() and stat.S_IMODE(parent.st_mode) == 0o700, 'Check directory')

def digest(p):
    with p.open('rb') as f:
        sha = hashlib.sha256()
        for block in iter(lambda: f.read(1024 * 1024), b''):
            sha.update(block)
        return sha.hexdigest()

def check_links(db):
    # Parent lookups use the primary keys. Keep only one record at a time.
    def check(ok):
        require(ok, 'Inconsistent SQLite record links')

    def identifier(value):
        check(isinstance(value, str) and value.strip() != '')
        return value

    def unique(pairs):
        obj = dict(pairs)
        check(len(obj) == len(pairs))
        return obj

    def decode(raw):
        obj = json.loads(raw, object_pairs_hook=unique)
        check(isinstance(obj, dict))
        return obj

    def identity(obj, key, nested='metadata'):
        extra = obj.get(nested)
        check(extra is None or isinstance(extra, dict))
        values = [identifier(o[key]) for o in (obj, extra or {}) if o.get(key) is not None]
        check(len(set(values)) <= 1)
        return values[0] if values else None

    def scope(obj, column=None, nested='metadata'):
        tenant = identity(obj, 'tenantId', nested)
        if column is not None:
            check(tenant is None or tenant == identifier(column))
        return tenant or column or 'local', identity(obj, 'userId', nested)

    def match(parent, child, required=False):
        check(parent[0] == child[0])
        if required or child[1] is not None:
            check(parent[1] == child[1])

    def execution(key, source):
        row = db.execute('SELECT payload FROM executions WHERE execution_id=?', (identifier(key),)).fetchone()
        require(row is not None, f"Orphaned records: {source} -> executions")
        obj = decode(row[0])
        check(obj.get('executionId') == key and identity(obj, 'executionId') == key)
        return scope(obj)

    for key, in db.execute('SELECT execution_id FROM executions'):
        execution(key, 'executions')

    for key, raw, saved in db.execute('SELECT execution_id,snapshot,snapshot_sha256 FROM checkpoints'):
        require(hashlib.sha256(raw.encode()).hexdigest() == saved, 'Checkpoint mismatch')
        obj = decode(raw)
        check(obj.get('executionId') == key and identity(obj, 'executionId') == key)
        # Some API callers persist an envelope around the snapshot.
        # Combine explicit identities before applying the legacy local default.
        inner = obj.get('snapshot', {})
        check(isinstance(inner, dict) and 'snapshot' not in inner)
        check(identity(inner, 'executionId') in (None, key))
        def combined(field):
            outer_value = identity(obj, field)
            inner_value = identity(inner, field)
            check(not outer_value or not inner_value or outer_value == inner_value)
            return outer_value or inner_value
        effective = combined('tenantId') or 'local', combined('userId')
        match(execution(key, 'checkpoints'), effective, True)

    for eid, key, tenant, raw in db.execute('SELECT event_id,execution_id,tenant_id,payload FROM events'):
        obj = decode(raw)
        check(obj.get('id') == identifier(eid) and obj.get('executionId') == key)
        child = scope(obj, identifier(tenant), 'data')
        if key is not None:
            check(identity(obj, 'executionId', 'data') == key)
            match(execution(key, 'events'), child)

    unbound = 0
    for aid, key, raw, limits in db.execute('SELECT approval_id,execution_id,metadata,scope FROM approvals'):
        obj = decode(raw)
        check(obj.get('approvalId', aid) == identifier(aid) and obj.get('executionId', key) == key)
        # A v2 row has no tenant column. Verify linkage only. Never repair
        # missing authorization metadata or confer a right to resume.
        parent = execution(key, 'approvals')
        has_tenant = False
        for part in (obj, decode(limits)):
            for field, value in (('tenantId', parent[0]), ('userId', parent[1]), ('executionId', key)):
                if field in part:
                    check(identifier(part[field]) == value)
                explicit = identity(part, field)
                check(explicit is None or explicit == value)
                if field == 'tenantId' and explicit is not None:
                    has_tenant = True
        # Local approvals are exempt from the warning, never from validation.
        if parent[0] != 'local' and not has_tenant:
            unbound += 1

    for key, state, raw in db.execute('SELECT key,status,payload FROM idempotency'):
        obj = decode(raw)
        check(obj.get('key') == identifier(key) and obj.get('status') == state)
        if obj.get('operationId') is not None:
            check(obj['operationId'] == key)
        check(identity(obj, 'executionId') == obj.get('executionId'))
        match(execution(obj.get('executionId'), 'idempotency'), scope(obj))

    for wid, tenant, state, raw in db.execute('SELECT workflow_id,tenant_id,state,payload FROM workflows'):
        obj = decode(raw)
        check(obj.get('workflowId') == identifier(wid) and obj.get('state') == state)
        scope(obj, identifier(tenant))

    for wid, token, worker, raw in db.execute('SELECT workflow_id,lease_id,worker_id,payload FROM workflow_leases'):
        row = db.execute('SELECT tenant_id,payload FROM workflows WHERE workflow_id=?', (wid,)).fetchone()
        obj = decode(raw)
        require(row is not None, 'Orphaned records: workflow_leases -> workflows')
        check(obj.get('workflowId') == wid and obj.get('leaseId') == identifier(token)
              and obj.get('workerId') == identifier(worker))
        match(scope(decode(row[1]), row[0]), scope(obj))

    # Audit history can survive deletion. Validate scope when the memory still exists.
    for mid, tenant, area, raw in db.execute('SELECT memory_id,tenant_id,scope,payload FROM memories'):
        obj = decode(raw)
        check(obj.get('id') == identifier(mid) and obj.get('scope') == area)
        scope(obj, identifier(tenant))
    for eid, tenant, area, mid, raw in db.execute('SELECT event_id,tenant_id,scope,memory_id,payload FROM memory_audit'):
        obj = decode(raw)
        check(obj.get('id') == identifier(eid) and obj.get('memoryId') == mid and obj.get('scope') == area)
        scope(obj, identifier(tenant))
        if mid is not None:
            row = db.execute('SELECT tenant_id,scope FROM memories WHERE memory_id=?', (identifier(mid),)).fetchone()
            if row:
                check(row[0] == tenant and (area is None or area == row[1]))


    return unbound

def inspect(p):
    cold(p)
    db = sqlite3.connect(p.as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'Integrity check failed')
        # v2 has no declared foreign keys. Validate its logical references below.
        require(db.execute('SELECT version FROM schema_migrations ORDER BY version').fetchall()
                == [(1,), (2,)], 'Expected schema 2')
        require('resume_lease' not in {r[1] for r in db.execute('PRAGMA table_info(checkpoints)')},
                'Unexpected lease column')
        tables = {
            'executions':'execution_id payload updated_at',
            'checkpoints':'execution_id sequence checkpoint_id reason created_at snapshot snapshot_sha256',
            'events':'event_id execution_id goal_id type timestamp payload tenant_id aggregate_id sequence',
            'idempotency':'key payload status updated_at',
            'approvals':'approval_id execution_id step plan_revision tool capability scope issued_at expires_at used used_at metadata',
            'workflows':'workflow_id tenant_id state updated_at payload',
            'workflow_leases':'workflow_id lease_id worker_id acquired_at expires_at payload',
            'memories':'memory_id tenant_id scope state type semantic_key text payload',
            'memory_audit':'event_id tenant_id scope memory_id operation_id occurred_at payload',
        }
        names = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        for t, columns in tables.items():
            require(t in names and set(columns.split()) <= {r[1] for r in db.execute('PRAGMA table_info('+t+')')},
                    'Incomplete v2 schema')
        unbound = check_links(db)
        return unbound, {t: db.execute('SELECT count(*) FROM ' + t).fetchone()[0] for t in tables}
    finally:
        db.close()

def main():
    require(len(sys.argv) in (4, 5), 'Invalid arguments')
    require(sys.platform == 'linux' and sys.version_info >= (3,10), 'Requires Linux and Python 3.10+')
    mode, source, target, *expected = sys.argv[1:]
    require((mode == 'backup' and not expected) or (mode == 'restore' and len(expected) == 1), 'Invalid arguments')
    src, dst = pathlib.Path(source), pathlib.Path(target)
    require(dst.is_absolute() and dst.parent.resolve(strict=True) == dst.parent, 'Check destination')
    require(not os.path.lexists(dst), 'Destination exists')
    if os.name == 'posix':
        parent = dst.parent.stat()
        require(parent.st_uid == os.geteuid() and stat.S_IMODE(parent.st_mode) == 0o700, 'Private destination required')
    sidecars(dst)
    cold(src)
    checksum = digest(src)
    if mode == 'restore':
        require(checksum == expected[0], 'Backup checksum mismatch')
    before = inspect(src)
    # Publish only a fully verified file, atomically and without replacing anything.
    published = False
    try:
        with tempfile.TemporaryDirectory(dir=dst.parent, prefix='.cold582-') as directory:
            tmp = pathlib.Path(directory) / 'pending.db'
            with src.open('rb') as reader, os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as writer:
                shutil.copyfileobj(reader, writer)
                writer.flush()
                os.fsync(writer.fileno())
            cold(src)
            require(checksum == digest(tmp) == digest(src) and inspect(tmp) == before, 'Unverified copy')
            sidecars(dst)
            os.link(tmp, dst)
            published = True
            tmp.unlink()
        fd = os.open(dst.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        cold(dst)
        require(digest(dst) == checksum, 'Final checksum mismatch')
    except (Exception, SystemExit):
        if published:
            sys.exit('Published but unconfirmed: preserve destination and verify separately')
        raise
    unbound, counts = before
    if unbound:
        print(f'Warning: approval tenant absent: {unbound}. Parent link only. Review before resuming.', file=sys.stderr)
    print('VERIFIED', checksum, counts)

if __name__ == '__main__':
    try:
        main()
    except sqlite3.DatabaseError:
        sys.exit('Invalid or unreadable SQLite database')
    except FileExistsError:
        sys.exit('Destination exists')
    except OSError:
        sys.exit('Copy or sync failed')
    except (ValueError, AttributeError, TypeError):
        sys.exit('Invalid checkpoint or database metadata')
