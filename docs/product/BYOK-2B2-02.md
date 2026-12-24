# 2B2-02 — direct provider projection and capture-only dispatch contract

This builds on the isolated #540 scoped grants and rate admission. There is
**no production consumer, default network path, real provider request or real
key** in this slice. It proves an internal contract, not that text does or does
not leave ORIENT outside this boundary. The trusted dependencies are a
scope-checking synchronous `readOwn` and an injected wire primitive; real
account/session authentication, enforced local inference/uncertainty and
network egress, and durable conversation lifecycle remain separate gates.

## The one approved destination and projection

Only the explicit OpenAI catalog entry, including its exact model identifier,
is accepted for dispatch: POST `https://api.openai.com/v1/chat/completions`.
No implicit default, arbitrary model/URL, OpenRouter, Gemini, Groq, fallback,
retry, tool or redirect. The existing general catalog/router is unchanged.
This is not proof the model is available or the account/key works.

The trusted conversation store reads only the specified conversation under
an issued ordinary-user principal. The exact selected current PENDING turn ID
and input must match the last turn. CURRENT_ONLY includes the fixed answer-only
system text and current user text, nothing from prior turns. COMPLETED_HISTORY
also includes earlier COMPLETED input/answer pairs in order, never unrelated
conversations, failed/cancelled/indeterminate turns, memory, identity or
metadata. A previous PENDING turn is invalid. Bounds are 4,000 input and
12,000 answer UTF-16 code units, 64 messages (including system/current),
64 KiB serialized request, and at most 4,096 turns traversed in history mode.
Oversized/invalid selected context is refused, never silently truncated;
CURRENT_ONLY does not traverse old turns. These are engineering bounds, not
a measured provider context window.

The preview contains the exact deep-frozen messages, endpoint, model and
context choice. Its cached serialized body is the only body passed to the
injected wire. No caller-supplied message array. Preview, approval and
dispatch use an opaque, non-serializable-as-authority handle scoped to the
same tenant/user/session, binding, conversation/turn, content and key
generation. Approval and dispatch re-read the own projection; any mismatch,
expiry, invalidation or replaced grant invalidates the handle. A changed
preview invalidates older approved differing content/selection; reapproval
replaces prior approval even for identical content. Expiry is 60 seconds
from preview, not extended by approval. Previews and abstract #540 leases
share caps (max two per credential scope and 256 total). Plain selection-only
consent/lease cannot dispatch and projected consent cannot mint an abstract
lease. Expired/refused/consumed projection approval is not active consent.

## Wire and result semantics (capture proof only)

The trusted wire must synchronously begin the single attempt, consume the
temporary authorization Buffer before returning, and settle its promise
with normalized `{status, answer}` (200 text only) or a refusal status.
No client-controlled injection; no secret getter. Owned credential and
temporary authorization buffers receive best-effort wiping, not a guarantee
of erasing JS strings, copies or whole-process memory. No provider error body
or credential is included in public results; reflected raw and tested encoded
credential canaries in answer or projected text are refused. No logging.
Grant/lease admission and wire use the same #540 rate gate. One attempt is
charged once at initiation, including 401 or uncertain result, without
refund/queue/retry. A correctly scoped attempted dispatch consumes its handle
even on refusal. One outstanding wire per user, two per instance. An
uncooperative primitive occupies its slot until it settles even after timeout
or abort; no automatic retry. The response deadline (30 seconds maximum)
bounds returned answers, not synchronous code or downstream termination.

- NOT_DISPATCHED: no wire invocation (invalid scope, missing/stale consent,
  changed projection, rate refusal, busy, etc.).
- SENT: the injected primitive supplied a final response: 401 maps to
  REMOTE_AUTH_FAILED, 200 normalized text to REMOTE_ANSWER, other statuses
  or invalid normalized responses to REMOTE_PROVIDER_FAILED. A response
  after deadline, scope fence or changed projection yields REMOTE_STALE,
  never an answer. A **simulated** 401 is exactly one capture invocation,
  not evidence that a remote upstream received text.
- UNKNOWN: initiation threw, rejected, timed out, was interrupted without
  a final response, or returned invalid/interim status. No automatic retry;
  delivery cannot be inferred from rate admission or a transport failure.

Revoke, logout, disable, rotation, grant replacement and shutdown abort
matching active attempts, clear pending handles and prevent late answers.
A selected conversation is re-read prior to releasing an answer, so changes
or removal refuse late text; actual storage deletion/cancel signal wiring
and durable history commit stay in 2C. No persistence writes, reserve,
reconcile, provider configuration, UI, HTTP, Runtime, learning or account
changes by this module. Scoped status remains internal; aggregate telemetry
must not be exposed before pre-2C review. Tombstone overflow and key alphabet
compatibility gates from 01A remain pending. No change to rate caps.

## Acceptance and remaining gates

Run `node --test --test-reporter=tap test/unit/core/answer-only/byok/*.test.js`.
Synthetic independent markers distinguish prior completed history, other
conversation, local memory, identity, failed/abandoned input and current text.
Tests compare exact frozen preview vs captured bytes, check one-use and
selection/content change, foreign/forged scopes, lifecycle and rate fences,
bounds, abort/timeout/late results, key canaries, detector self-tests and zero
network spies. Real disposable Linux JSON and SQLite conversation stores
verify scoped read-only projection; current turn remains PENDING and records
unchanged after capture. No actual provider response, inference, OS isolation,
real network delivery, or device acceptance is proved.

2B2-03: separate native HTTPS client with pinned origin, verified DNS/TLS,
no redirects/proxy/unexpected IPv6, bounds and local-only server acceptance.
2B2-04: only after separate direct owner approval, actual provider validation
with owner's own key; no real key/request authorized by this slice.
