# 2C-01B — durable local-not-ready turn (activation blocked)

This document describes the durable local-model-not-ready branch of the
HTTP contract. See [2C-01C-1](USER-CHAT-2C-01C.md) for the current
deterministic admission, static replies and completed own lookup. Neither
slice is model inference, a
user-facing composer, remote-provider access or a release. The flag stays
off by default. Only native Linux with JSON/SQLite and configured owner
authentication infrastructure plus a trusted ordinary-user resolver can
compose these routes. The owner cannot read or submit an ordinary user's
conversation. No generic task/agent path, credential, model or external
network request is used. No provider intent, remote provenance or migration
is implemented.

**Activation blockers:** a v1/v2 root (even a marker) refuses v3 without
creating its root; reverse opening also refuses. This is not migration.
Existing installations with earlier history cannot use v3 until a reviewed,
non-destructive migration is complete. The owner archive explicitly excludes
the separate v3 history and sidecars, as it does v1/v2. It cannot recover
user history. A reviewed history backup/recovery and privacy contract
must address that limitation before activation, not after; no promise of
recoverable history or real-user activation is made by this slice.

## Store and state

The existing verified lifetime installation lock protects one lazy v3
store in the actual app. Only authenticated initialize opens it. The root
is `data/agent/conversations-v3`, aggregate schemaVersion 3; its independent
SQLite database has user_version 3. Both engines enforce the same exact
aggregate, existing generations, one PENDING per scope and 8 MiB quota.
Source LOCAL and allowlisted failure code are stored in the same aggregate
as the turn. PENDING, COMPLETED, FAILED, CANCELLED, INDETERMINATE remain
valid states for later reviewed local inference. v2 retains its original
shape and failure allowlist, with no destructive conversion.

For the ANSWER_ONLY / local-model-not-ready branch, a verified
create/append ticket is used once, then
reserve and transition to FAILED/LOCAL_MODEL_NOT_READY occur in a single
adapter transaction. Only the final record is serialized; no model slot
or PENDING escapes, and reservation quota is released. Return the exact
terminal receipt after durability is confirmed (HTTP 200 describes the
recorded failure, not a successful answer). This FAILED receipt contains
no answer; no retry or dispatch. The separate deterministic static-reply
branch is documented in [2C-01C-1](USER-CHAT-2C-01C.md). A storage error during a turn without a verified receipt returns
503 ANSWER_RECEIPT_UNKNOWN / INDETERMINATE; that is an observation, not
a fabricated durable state. The client already holds the issued opaque
pair and can look it up after authenticated recovery. A missing/foreign
pair yields the identical UNKNOWN projection, with no proof of transmission
or authorization to replay. Explicit recovery of a pre-existing abandoned
PENDING is scoped and uses the existing terminal fence; reads never recover.
A pre-submit cancel consumes the exact valid session-bound ticket without
creating a turn; terminal turns cannot be cancelled or rewritten. Expired
tickets fail without creating a turn. No live inference cancel endpoint
is claimed by this slice.

## Exact HTTP family

Under /api/v1/user/chat:

- GET /session remains the existing AUTH_ONLY bootstrap, no write.
- POST /initialize accepts {}. Explicitly reconciles the verified own scope,
  returns process-local initTag and answerReady:false.
- POST /tickets accepts {kind:"create"} or {kind:"append",conversationId}.
  Returns issued pair and ticket only. Tickets expire in 60 seconds.
- POST /turns accepts {kind,ticket,input}. For ANSWER_ONLY when the local
  model is not ready, it returns HTTP 200, state FAILED,
  conversationId/requestId/turnId, source LOCAL and failureCode
  LOCAL_MODEL_NOT_READY with an Arabic not-ready message, no answer.
  For static COMPLETED receipts and the future ready-model contract,
  see [2C-01C-1](USER-CHAT-2C-01C.md).
- GET /conversations/:id/requests/:requestId is scoped read-only lookup.
  Known turns expose state/turnId/conversationId, local source and typed
  failure reason. Only an authenticated own COMPLETED turn also exposes
  its stored answer; FAILED and other non-COMPLETED states have no answer.
  Missing and foreign pairs return identical UNKNOWN, no content.
- POST /turns/cancel accepts {kind,ticket}; consumes an unused ticket
  and returns the exact issued pair. Never cancels a committed terminal turn.

All other paths are unregistered, no owner fallback. Exact raw target,
no query/normalized aliases, no CORS. Same-origin mutations require one
ordinary-user cookie, current server-held principal, the existing session
tag and CSRF after bounded body arrival. An additional initTag HMAC binds
the verified sessionTag to explicit initialize, not authorization, and
is checked only with current authentication. Both tags are sent as headers
(`X-Orient-User-Chat-Session`, `X-Orient-User-Chat-Init`), not URLs or
logs; no persistent browser storage. Missing/invalid init proof responds
uniformly. Mutations recheck the session immediately before synchronous
store work; a session lost before response cannot receive a new receipt.
In flag-on composition, account/session invalidation is synchronous before
pairing cleanup; a superseded account rotation cannot issue a late session.
No change to the flag-off auth contract.

Strict flat JSON string-field schemas, decoded duplicate keys (including
escapes) rejected, fatal UTF-8 after combined chunks. Turn limit 32 KiB wire
bytes (4000 UTF-16 semantic units plus issued ticket and permitted JSON
encoding); other mutation routes 4 KiB. Five-second absolute body
deadline, rejected incomplete request closes the connection. 413 is the
wire limit; a 400 CONVERSATION_INPUT_INVALID is the semantic limit.
No real model-context decision is made without inference readiness.
Audit collapses this family into the existing unmatched template; no IDs,
body, ticket, tags or user-agent. Response no-store/no-referrer/nosniff.
Store closes before the installation lock is released; close failure
exits without acknowledging a safe close or releasing that barrier.

## Acceptance

Actual disposable app, synthetic users, JSON/SQLite flags 0 and 1;
real auth/CSRF/session-init HMAC, own/foreign lookup and durable reopened
history. True split Arabic UTF-8, ASCII/Arabic/emoji/escaped JSON parity at
4000 units with real issued tickets, duplicate JSON and isolated duplicate
Host refusal, expired/cancelled tickets and zero writes for invalid
admission. Process SIGKILL before/after the single JSON rename or SQLite
COMMIT with no persisted PENDING and no replay, direct store v3 future
PENDING/recovery fences, refused legacy roots. Owner backup/restore
exclusion tested on v3 data and opaque sidecar fixtures. No actual local
model, wire call, key, real account activation, Windows/PG or UI claim.
