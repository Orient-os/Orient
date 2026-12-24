# Ordinary-user conversation lifecycle — internal 2A2
The 2A1 contract was never enabled for real user data. This replaces its
internal interface, not the HTTP/desktop application. The product still has
no ordinary-user model responses or saved history in its UI.

## Isolation and admission
The native Linux store accepts only issued role=user persistence principals,
under the verified lifetime installation lock. A later integration must
reauthorize each request from the actual authenticated session, origin/CSRF
and explicit confirmation where appropriate. No owner fallback, arbitrary
scope or paths, external model calls, app composition or account wiring.

- `issueCreate(principal)` and `issueAppend(principal,conversationId)` mint a
  process-key authenticated 60-second single-operation ticket; runtime creates
  new opaque request identifiers and the initial conversation identifier.
  The ticket MAC binds the issued tenant/user/session; the payload includes
  only kind, opaque IDs, scope generation, conversation generation, create
  epoch and expiry. It contains no text, digest of text, or session secret.
  Up to two outstanding tickets per tenant/user (checked first), 256 total;
  expired tickets are pruned on subsequent issue. Authenticated consumption
  removes the ticket before trying a mutation; any reuse is rejected, even
  if the first command failed. Signature, expiry, wrong operation or scope
  rejection does not consume the slot. A new process invalidates old tickets.
- `createAndReserve(principal,ticket,input)` requires the original creation
  epoch, then atomically increments it and inserts the first PENDING turn.
  A competing create loses with CONVERSATION_CREATE_STALE; it is a definite
  rejection, not an unknown commit. A caller must offer a new explicit
  submission with a new ticket/request ID, never silently reissue.
- `appendAndReserve(principal,ticket,input)` requires an existing conversation
  and current scope/conversation generation; it never creates a missing one.
  Both paths enforce **one active turn per scope** and reserve quota before
  dispatch. An immutable successful reservation includes the attempt fence
  and an in-process AbortSignal; it is not an external response.
- `commitTurn`, `failTurn`, `cancelTurn` require exact pending attempt and
  generation. Terminal states are immutable. A transition to INDETERMINATE
  atomically releases the same reservation in the same commit, as do the
  other terminal transitions. No transaction spans inference. No retry
  dispatch after ambiguous writes. A failed or unknown write cannot be
  acknowledged as committed.
- `lookupOwnRequest(principal,conversationId,requestId)` is a scoped, no-write
  state lookup for an existing request. A missing request returns UNKNOWN
  (no content and no guessed outcome). A later UI should tell the person
  “مصير الرسالة غير معروف، أعد الإرسال” and require an explicit new
  submission with a fresh ticket and request ID. Never replay an old command.

## Reads and lifecycle
`readOwn(principal,id)` returns only that conversation, not the aggregate.
`listOwn(principal,{limit,cursor})` (1–100 rows) returns metadata and a
scope/session/revision-bound cursor. The other read operation is
`exportOwn(principal)`. All use JSON bounded read or SQLite scoped SELECT
(no BEGIN IMMEDIATE, DDL, UPDATE, INSERT, checkpoint, or recovery mutation).
SQLite may acquire WAL/SHM read locks; this is not a promise of zero physical
OS bookkeeping. If an abandoned PENDING exists, reads refuse with
CONVERSATION_RECOVERY_REQUIRED. `reconcileOwn(principal)` is an explicit
internal recovery command, called before admitting work for a scope by a
later startup/maintenance integration. It atomically marks abandoned turns
INDETERMINATE, releases reservations, and never dispatches. Live attempts
stay pending.

`deleteOwnConversation` deletes one conversation; `deleteOwnHistory` deletes
all in scope. The create epoch bump and content removal occur in **one**
durable commit, without acknowledgement before that commit. Preserve only
scope metadata, epoch and revision after clearing; no per-message hashes,
IDs or unbounded tombstone list. Single delete does not change the unrelated
conversation's completion generation. Delete-all also changes the scope
generation. Counter overflow stops rather than resetting. An active
attempt in the deletion scope receives an abort notification, and a
synchronous barrier prevents reentrant read/admission/finish during mutation.
User content is logically removed; physical copies in protected WAL/DB
pages, OS snapshots or external exports are not promised erased.

`disableOwnConversationScope` and `deleteOwnConversationScope` are **internal
only**. The barrier blocks reads/export/admission/finish immediately, signals
active cancellation, then commits the fence with status and cancellation or
deletion. Disable retains inaccessible history, with no implicit reactivation.
Delete stores a minimal DELETED scope with no conversation contents, and
the scope identity must not be reused. The actual account/session revocation
and account deletion protocol remains a separate reviewed integration;
these methods neither delete an account nor use the installation-wide
tenant/all deletion CLI. No routes or permission expansion in 2A2.

`setQuotaOwn` may reduce or restore the logical quota up to 8 MiB, with
reservation and lifecycle metadata headroom (128 bytes) included in admission
and quota changes. A lower quota cannot discard data. User input max 4000
and answer max 12000 UTF-16 units, exact strings and strict encoding preserved.

## Schema and portable own export
Separate canonical `data/agent/conversations-v2` root, aggregate schemaVersion 2,
SQLite user_version 2 and separate database. No migration: presence of the
legacy conversations-v1 root, even a marker, refuses opening before creating
v2. Unexpected payload versions, schema and unsafe paths refuse; no content
in diagnostics. Never discard legacy files automatically. #529's owner
archive excludes both roots and sidecars; it never exports other users.

Export is a bounded in-memory projection of one caller's snapshot, never a
temporary export file. UTF-8 JSON shape, version 2:
```json
{
  "schemaVersion": 2,
  "exportedAt": "2026-12-24T00:00:00.000Z",
  "conversations": [{
    "id": "a0deda76-467b-41f0-9f21-deeeec53a55b",
    "createdAt": "2026-12-24T00:00:00.000Z",
    "updatedAt": "2026-12-24T00:00:01.000Z",
    "turns": [{
      "id": "3d40af38-dd83-4bfc-884a-0b91be77e745",
      "createdAt": "2026-12-24T00:00:00.000Z",
      "endedAt": "2026-12-24T00:00:01.000Z",
      "state": "COMPLETED",
      "input": "Synthetic question",
      "answer": "Synthetic reply",
      "failureCode": null
    }]
  }]
}
```
Number schemaVersion, UTC ISO timestamp strings, arrays of objects with
opaque user-visible string IDs. State enum PENDING/COMPLETED/FAILED/
CANCELLED/INDETERMINATE; endedAt is null only when pending; answer string
only when completed; failureCode is ANSWER_UNAVAILABLE/ANSWER_FAILED/
ANSWER_TIMEOUT only on FAILED, null otherwise. No epoch, revision, internal
attempt/request IDs, tickets, scope identifiers, reservations, content
digests or authorization metadata. Strings are preserved exactly.

## Evidence and limits
The lifecycle tests use real JSON and SQLite adapters with synthetic content,
including deletion and late replay, revision/fencing, quota, ticket caps,
failed validation, and read refusal without writes. Process SIGKILL tests
exercise reserve, finish, explicit recovery and deletion at actual commit
boundaries. Injected filesystem/SQLite write errors are not a full-disk or
power-loss test. Canary child tests use an isolated repo, TMPDIR, HOME/XDG,
logs and dump paths, inspect JavaScript file mutations and native writable
descriptors, check ticket shape/text-derived markers, stdout/stderr and
scan the controlled destinations. Linux test subprocess sets both core-file
limits to zero, verifies /proc/self/limits and disables Node automatic
diagnostic reports. The optional full native file syscall trace is:
```sh
ORIENT_CONVERSATION_SYSCALL_TRACE=1 node --test test/unit/infrastructure/conversation-canary.test.js
```
It requires strace and ptrace permission. If unavailable, do not claim
complete kernel-level destination coverage. No production deployment,
Windows native evidence, actual user account checks, inference or full
recovery backup is provided by this change. Account/session integration,
user-facing backup warning or full recovery, scoped answer/UI and Windows
acceptance remain release blockers.
