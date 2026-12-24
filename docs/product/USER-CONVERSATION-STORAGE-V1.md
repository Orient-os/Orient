# User conversation aggregate — 2A1 internal storage contract

Historical 2A1 contract; superseded by [internal 2A2 v2](USER-CONVERSATION-STORAGE-V2.md). No v1 migration or real user history was enabled.

**Not a released capability.** This slice is an internal repository contract with
synthetic acceptance fixtures. No Runtime composition, public HTTP route, user
interface, inference, credentials, or permission has been activated. The read-only
user task chat does not use this store yet.

## Scope and format

A validated, issued ordinary-user persistence principal supplies the tenant and
user identifiers. Caller-supplied account scopes, owner sessions, and forged
principals are rejected. An absent conversation and a foreign conversation
produce the same not-found result. This is application isolation, not protection
against the operating-system account that owns the data.

There is one canonical aggregate (schemaVersion 1) for each tenant/user pair:
revision, generation, logical quota, conversations (opaque UUID, generation,
created/updated timestamps), and turns (opaque turn/request/attempt UUIDs,
timestamps, state, exact user input, optional exact completed answer, bounded
failure-code enum and reserved bytes). The input and answer each have one
logical copy in that aggregate. No derived title, text digest, receipt content,
generic execution/idempotency/event/checkpoint, owner chat, memory, metrics or
log entry contains the user text. Errors are fixed enum codes; they do not
contain the underlying exception, text, size, or derived content. Invalid
encoding, unsupported schema versions, inconsistent state/identity and corrupt
payloads fail closed. The store neither trims nor normalizes text.

For the first internal slice only:
- Native Linux with the existing runtime lifetime maintenance lock. The lock
  strategy is separate from the storage contract; it verifies the minted lock
  capability, inode, nonce, current process identity and canonical roots. It
  never steals an active or uncertain lock by age. The conversation feature
  is unavailable on unsupported platforms; the rest of ORIENT is unchanged.
- Default canonical repository `data/agent/conversations-v1` only. Filesystem
  aliases, different roots, mismatched persistence engine markers and uncertain
  storage ownership are refused. No optional data-root migration or adapter
  conversion is included. Only one store instance per protected root.
- JSON: one private file per account, named by a digest of the **identity**, not
  conversation content. SQLite: a separate private database with one row per
  (tenant, user), one JSON payload and CAS revision, independent schema version
  1. It never adds a table to the existing runtime database. PostgreSQL is not
  supported; no fallback.

## Quota, state and recovery

- Default: **8 MiB logical committed + reserved bytes per account**, including
  serialized UTF-8 text/metadata. Input: 4000 UTF-16 code units, answer: 12000;
  reject malformed strings, never truncate. Pending reservation accounts for
  six serialized bytes per possible answer code unit plus a 512-byte terminal
  metadata bound. All permitted terminal transitions are checked against the
  reserved bound. One pending turn per account; limits are not message counts.
- This is a **logical** quota, not reserved disk space. Actual disk use may be
  greater, e.g. the old and temporary JSON files, SQLite WAL and reused
  database pages. A physically full disk can still prevent a logically allowed
  write. Failure is reported without acknowledging undurable content; the
  store is blocked until authoritative state can be safely reopened. No blind
  retry, eviction or automatic history expiration. Later user quota settings,
  export and deletion are separate reviewed lifecycle work.
- Reserving a turn persists PENDING before any future provider dispatch. A
  duplicate request UUID with identical conversation/generation and exact input
  returns the existing receipt; different inputs/targets conflict. Only the
  first reservation is marked reserved. Failure/cancellation/finish require
  the same attempt and generation; terminal turns are immutable. A completed
  answer and COMPLETED state are one commit. There is no provider dispatch in
  this slice.
- JSON: verify private directory/lock and file identity; write exclusive 0600
  same-directory temp, fsync file, close, verify old identity, atomic rename,
  fsync directory. Successful return follows durability. Orphan candidate
  temps are never authoritative; validate recognized names/private single-link
  files before cleanup under exclusive ownership. Unexpected artifacts or a
  corrupt authoritative record fail closed.
- SQLite: checked private connection and sidecars; WAL and synchronous FULL;
  BEGIN IMMEDIATE, scoped select, record validation and revision CAS, COMMIT
  with ownership/storage checks. A failed rollback or ambiguous commit poisons
  the connection. Short transactions end before any future browser/model I/O.
  SQLite owns its WAL/SHM; never manually remove sidecars. Host/filesystem
  durability depends on the configured storage honoring synchronization.
- After SIGKILL or restart, an unproven previous PENDING turn is atomically
  marked INDETERMINATE before it is returned by a scoped read or before a new
  reservation on that account. No automatic re-dispatch; retry of the old
  request returns its existing state. A fresh intentional request has a fresh
  UUID. If the old maintenance lock is stale, use the explicit documented
  maintenance recovery command before opening the store. If lock provenance is
  unverifiable, nothing is overwritten.
- A process crash before the candidate is published leaves the previous
  record. After the durable completion and before a caller receives the
  result, the answer survives and duplicate requests read it. A host crash
  between rename and directory fsync may preserve old or new state; never
  infer completion from an unacknowledged temporary file. Interrupted recovery
  is repeatable. A terminal state blocks late completion.

There is no promise of physical erasure. Protected transient temp files,
WAL/SHM or database pages and external OS snapshots may retain physical bytes.
The contract is logical single-copy and application-level access control. It
does not silently enable core dumps or diagnostic captures; operational dump
handling and secure deletion are outside this internal storage slice.

## Release blockers / follow-up

- **Before a real user's first saved turn:** finish history lifecycle (user
  export/deletion, quota controls, generation fencing and cancellation) and
  provide a reviewed recovery path. The current #529 personal/owner archive
  explicitly excludes ordinary-user conversation JSON files, the conversation
  database and sidecars. It neither restores these histories nor modifies a
  target's existing conversation store. Before enabling real user history, a
  full recovery backup must support these conversations or restore must give an
  explicit user-visible warning that conversations will not be recovered.
  Owner backup never exports other users' conversation content.
- **Before the first cross-platform release:** implement/verify a native
  Windows lifetime lock strategy and run actual Windows desktop storage and
  crash/permission acceptance. Current Linux tests and simulated platform
  refusal are not Windows acceptance. Other platform support remains unverified.
- Do not describe local/cloud responses, voice, web search, booking, or a
  personal-assistant launch as delivered merely because this repository contract
  exists.

Tests cover actual JSON/SQLite storage, opaque IDs and scoping, exact text,
quota including escaped characters, deterministic filesystem/SQLite write
refusal and ambiguous commit, real SIGKILL/reopen with explicit stale-lock
recovery, capacity diagnostics (time is diagnostic, not a CI threshold),
WAL checkpoint with a held reader, and the unchanged owner export/restore
allowlist. All test messages are synthetic.
