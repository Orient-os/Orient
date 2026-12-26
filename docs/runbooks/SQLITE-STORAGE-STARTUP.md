# SQLite storage startup and sidecar lifecycle

The file-backed SQLite adapter uses the private storage directory as its
cross-user boundary. Only the ORIENT service account should be able to change
the directory entries. A new database is exclusively created with private
permissions before SQLite opens it. A previously observed database that
disappears is an error; it is not a new database.

A WAL, SHM or rollback journal may legitimately disappear when another SQLite
connection closes. The adapter revalidates an observed disappearing **optional
sidecar** once, from scratch. If it is now absent, absence is accepted; if it
reappears, its type, identity, link count, owner and permissions must all pass.
Repeated disappearance fails with `SQLITE_SIDECAR_DISAPPEARED`; a real hard link
fails with `SQLITE_STORAGE_FILE_LINKS_INVALID`, and an observed inode
substitution fails with `SQLITE_STORAGE_FILE_INODE_CHANGED`. Symlinks,
non-regular files and foreign owners are still rejected. Database absence is
not covered by the sidecar recheck.

The incident on main `e84ea019` was specifically
`SQLITE_STORAGE_FILE_LINKS_INVALID` at the original nlink check, not a chmod
failure. The native CI log did not record the observed nlink value. A controlled
test reproduces that error using a real zero-link inode snapshot after SQLite
unlinks its sidecar. A separate controlled test reproduces the original
`SQLITE_STORAGE_FILE_PERMISSIONS_INVALID` with ENOENT during path-based chmod.
These are distinct observations; the exact native CI lookup interleaving is
not proven by the controlled test.

## Concurrent Linux close during startup

For #554, the failing Node 24 job reached the zero-link check on the one
fresh inspection. It did not record the first observation or the filename.
On local ext4, a separate process closing a real SQLite connection reproduced
the same error during a single close. Two consecutive lookups can still see
the same detached inode. This is a reproduced failure mechanism. The exact
sequence in the original CI job remains unknown.

On Linux, after a sidecar disappearance the adapter reads one entry from the
private parent directory and closes the directory before the one fresh
inspection. [Linux directory locking](https://docs.kernel.org/filesystems/directory-locking.html)
serializes directory iteration with an unlink holding the parent exclusively.
The entry itself has no authority. Only the fresh checks decide whether
startup can proceed. Directory errors and repeated disappearance still
abort startup. No SQLite file is opened by this synchronization step.
No migration timeout, retry count or validation rule changes.

To exercise a single close at a time, set `TMPDIR` to a local ext4 directory
owned by the test user and run `node scripts/sqlite-sidecar-close-probe.js`.
The optional probe creates an isolated throwaway database, runs 3,000
open/close cycles in a child, and checks sidecars 24 times per cycle before
allowing the next open. A failed check or incomplete run gives a nonzero
exit code. A clean result depends on scheduling and filesystem behavior.
The controlled regression tests also cover the stale observation and a
directory read failure without requiring a particular OS scheduling order.

## Why live security checks must not open file descriptors

On Linux with SQLite's POSIX locking, closing **any** descriptor for the same
inode in the same process can release process-associated `fcntl` locks. A
read-only descriptor is no exception. In a controlled test on Node 24.24.0,
a second process got SQLITE_BUSY during the first process's `BEGIN IMMEDIATE`;
opening and closing an extra SHM descriptor in the first process let the second
acquire the write lock while the first transaction was still open.

For that reason secure-file inspection while SQLite is open uses path metadata
only. Permission repair is restricted to pre-open, with no other tracked live
connection in the same process to the database. It uses `O_NOFOLLOW` and
`fstat`/`fchmod` on the same verified descriptor, not path-based chmod. The
adapter refuses unsafe permissions for a live connection with
`SQLITE_STORAGE_FILE_PERMISSIONS_INVALID`. This applies to both the main
database and sidecars; the normal SQLite connection and its own file
descriptors continue to be managed by SQLite itself.

Do not add a descriptor-based check to a live database, even if it only reads
metadata. Do not bypass the tracked connection lifecycle by mixing raw SQLite
handles, worker-thread SQLite clients or independently embedded adapters in
the same process. The offline data-maintenance CLI must remain separate from
the running Runtime. POSIX ownership and mode checks apply on POSIX platforms;
Windows is not claimed to have those permission semantics.

## Operator action

If startup fails, stop all ORIENT instances using the database and retain the
database and every existing sidecar together. Do not delete WAL, SHM, or
journal files to make the guard pass; committed data or crash recovery may
depend on them. Inspect the failed error code and actual filesystem metadata
with writers stopped. If the files remain unsafe, resolve ownership or
storage configuration with the service account before restarting. Repeated
sidecar churn should be investigated; do not increase the migration timeout
or weaken the link/type/owner checks as a workaround.

The regression suite includes a controlled actual SQLite close between file
inspection and repair, a real unlinked-inode snapshot, substitution and
hard-link rejection, bounded revalidation, and an independent-process lock
probe. It does not assert that every kernel/filesystem interleaving or physical
device recovery path has been reproduced.
