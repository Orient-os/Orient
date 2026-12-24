# 2B1 — internal answer-only contract (not activated)

This slice is a library, not an available chat feature. It adds no route,
session/account integration, second Runtime, owner experiment store, model
download, new dependency, or production model request. `ORIENT_ANSWER_ONLY_ENABLED`
defaults to 0 and accepts only literal 0 or 1; no component consumes it yet.
Ordinary user history is not enabled. Existing conversation APIs and schema
remain unchanged.

## Boundary

Compose exactly one coordinator per Runtime in a later reviewed integration.
Pass the already-issued ordinary-user persistence principal, never an owner
principal, mixed identity, client-generated principal, or account fallback.
The store remains the authority for scope, lifetime, quota, one-use tickets,
generation fences, and durable commits. Issue a ticket and retain the opaque
conversation/request IDs before submission; never retain the bearer ticket in
a log or durable browser cache. The caller must supply a session-lifecycle
AbortSignal on logout/disable/shutdown and enforce authentication at ingress
(2C; not implemented here).

The only model interface is a separate, sealed, local text guard. The local
transport is literal IPv4 loopback HTTP, a fixed trusted port, no redirect or
proxy, bounded JSON, only GET /api/tags and POST /api/chat, no pull/download.
The model name and 64-hex digest are pinned by trusted composition, independent
of client input; verify exact presence before each model request. No general
router, external providers or credentials, capability/tools, task planner,
memory, attachments, user files, owner chat, or execution/idempotency storage
is used. A text-plus-tool-call response is rejected in full; no dispatch.
The classifier admits exactly one object with one enumerated disposition:
ANSWER_ONLY, ACTION, UNSUPPORTED_ACTION or CLARIFY. Invalid classifier text
means clarification; unsupported actions get a fixed capability limitation.
Only ANSWER_ONLY calls the second phase. Completed turns of the same
conversation and current input form the bounded context. Input <=4000 and
output <=12000 UTF-16 code units; conservative UTF-8/context budget rejects
rather than silently dropping history. The effective tokenizer, context
window and behavior still require actual model-specific acceptance. Neither
a classifier nor a text generation model guarantees semantic truth; an answer
is not an action receipt. Test conversational Egyptian Arabic in the later
synthetic demonstration (advice vs send, supplied text vs accessing files,
ambiguous follow-up vs requested action).

The trusted transport/isolation dependencies are **not** an attestation by
themselves. A test stub returning true asserts a synthetic test condition, not
actual OS protection. There is no production isolation issuer or composition
in 2B1. The existing generic Ollama adapter is not modified or used as the
general router. Merely finding a model in /api/tags, seeing a loopback URL, or
setting OLLAMA_NO_CLOUD does not prove inference locality or no copies. For
real-user activation the subsequent reviewed integration must enforce egress
isolation for Runtime and daemon, trusted daemon identity/termination and
local model readiness, no-cloud startup, and verify model-specific cache,
logs, crash dumps and context behavior; otherwise refuse. A synthetic strace
observation is not a firewall or a production guarantee.

## Admission and terminal outcomes

Per coordinator (one per future Runtime): one outstanding attempt per
tenant/user; two across Runtime; no queue. `ANSWER_BUSY` has a typed
`retryAfterSeconds: 1` and restart indicator, not an HTTP status yet. Use one
monotonic deadline inclusive of preflight+classifier (10s), answer (45s),
commit (5s), total at most 60s; check before dispatch and commit. Model text
is sent only after durable store admission. A timeout/cancel discards late
output; no final text is returned until the exact durable completion receipt.
Synchronous storage commit cannot be interrupted; a late/ambiguous commit
returns INDETERMINATE/ANSWER_RECEIPT_UNKNOWN without answer or fabricated
rollback, and later authenticated lookup resolves actual state. Model
failure uses the allowlisted store failure codes only. Recovery-required
reads return unavailable, not reconcile. No automatic replay.

A cancelled operation which has not settled keeps its slot reserved; status
exposes active/stalled/restartRequired, and a blocked caller gets a typed
busy response. A dispatched HTTP request that loses its connection/aborts
without a trusted terminal response has unknown daemon termination: retain
its slot, even when the client promise rejects. A restart indication is not
permission to restart a user's system. The future operator path must stop
admissions, stop the **controlled model daemon and its work** (not just the
client socket), shut down this coordinator before store closure and lock
release, and perform authenticated recovery before returning to service.
No forced restart or global daemon manipulation is implemented here. A
stalled own scope must never be silently queued or retried. Shutdown marks
admission closed and aborts outstanding attempts; composition owns store
close and maintenance lock release.

2C must explicitly initialize/reconcile authenticated per-scope state with
same-origin CSRF protection before reads/submits, not on GET or startup with
a fabricated principal. Lookup the issued opaque pair before a deliberate
retry; UNKNOWN is not proof the former submission never committed. Lost
handle = unknown outcome, no auto-resend. Preserve deletion/disable fences.
User history is excluded from owner backup/export; make that limitation
visible prior to enabling real data. Intermediate SSE is deferred to 2C.

## Evidence

Run the new unit/core tests, actual JSON and SQLite process-cutoff scenarios,
and synthetic canaries (fake loopback daemon only):

```sh
node --test test/unit/core/answer-only/*.test.js test/integration/answer-only-crash.integration.test.js
```

For the optional native observation with `strace` available and permitted,
under Linux:

```sh
ORIENT_ANSWER_ONLY_SYSCALL_TRACE=1 node --test test/unit/core/answer-only/answer-only-canary.test.js
```

The child uses direct prlimit, zero hard and soft core limits, controlled
environment, disabled diagnostic dumps, synthetic input/answer markers and
derived encodings. JS write destinations and writable native descriptors are
observed; optional trace follows descendants and checks loopback connections
and allowed mutation paths. This covers only the synthetic fake daemon and
the ORIENT slice, not an actual inference daemon. Trace failure or unavailable
ptrace is not a pass. Avoid publishing raw trace contents.

Separate later acceptance, on the exact reviewed head, requires Mahmoud's
explicit approval before any real local model invocation. Use a disposable
known-local preinstalled model, synthetic Arabic fixture only, controlled
daemon and no real accounts. Record actual model version/backend/digest,
daemon identity/no-cloud restart evidence, both processes' network boundary,
log/cache destinations (disable persistent prompt cache where present; if
not verifiable refuse that backend), cold and warm ORIENT wall time, and
separate direct daemon control phase metrics. No paid/external inference,
no automatic model pull, and no Windows/device performance or production
privacy claim from a mocked/stub test.
