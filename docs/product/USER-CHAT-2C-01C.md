# 2C-01C-1 — deterministic local answer admission (activation blocked)

This slice extends [2C-01B](USER-CHAT-2C-01B.md). It connects the existing
ordinary-user POST to a single lazy deterministic coordinator bound to the
same v3 store, without loading the isolated inference coordinator or
local-model guard. The feature flag remains off by default. Deployment,
model installation, real inference, provider access, tools, file access,
UI, migration and account/session revocation fencing are not added here.
The existing Linux-only JSON/SQLite boundary, authentication, CSRF,
initialization proof, body limits, tickets, quota and recovery boundaries
remain in force.

## Admission and terminal receipt

POST `/api/v1/user/chat/turns` accepts exactly `{kind,ticket,input}`.
The HTTP and storage contracts reject malformed, empty or over-limit input
before a turn can be stored; input is never truncated. Direct classifier
callers must enforce the length limit before classification.

The deterministic classifier accepts no model, clock, randomness, I/O or
network dependency. Its explicit closed action-pattern table detects
selected Arabic/English action requests, not every possible action.
Recognized tool-call markup maps to UNSUPPORTED_ACTION; symbols-only text
maps to CLARIFY; ordinary unmatched text maps to ANSWER_ONLY. The output is
validated against the closed enum; unknown dispositions map to CLARIFY.
The classifier is not authorization to execute anything.

- **ANSWER_ONLY, model ready (future contract, not implemented by this
  slice):** only after the separately reviewed OS readiness, model,
  lifecycle, migration/history recovery and owner activation gates may the
  local answer-only inference path consume the verified ticket, reserve an
  attempt and generate text from authorized own context. It must not call
  tools or external providers. HTTP 200 ANSWER_COMPLETED may expose an
  answer only after the exact scoped COMPLETED/LOCAL receipt is durably
  committed. Timeout, cancel, failure or an uncertain receipt must never
  expose an uncommitted answer or silently retry. This is not a ready
  branch in the current production composition.
- **ANSWER_ONLY, model NOT_READY (the only ordinary-answer branch
  currently reachable):** reserve and fail in one adapter transaction;
  HTTP 200 LOCAL_MODEL_NOT_READY returns state FAILED, source LOCAL,
  failureCode LOCAL_MODEL_NOT_READY, conversationId/requestId/turnId and
  the existing Arabic not-ready message. No answer, model request,
  fallback, model slot or durable PENDING. The failure is saved, not a
  successful answer or an offer to use an external provider.
- **ACTION / UNSUPPORTED_ACTION / CLARIFY:** the closed static response is
  saved with the input as a LOCAL COMPLETED turn in one adapter
  transaction, with no durable PENDING and no model call. HTTP 200
  ANSWER_COMPLETED returns state COMPLETED, source LOCAL, failureCode null,
  conversationId/requestId/turnId and the stored fixed answer. It is a
  deterministic limitation/clarification, not a model-generated answer
  or evidence that an action ran. Neither a static reply nor a configured
  ordinary model provider makes answerReady true.

GET /session and POST /initialize continue reporting answerReady:false.
No request, configuration value or externally supplied guard can activate
inference through this deterministic route.

An invalid, expired or consumed ticket cannot create a new turn.
Pre-submit cancellation consumes an unused ticket without creating one.
The prior error/status mapping applies. A storage failure or invalid
terminal receipt can yield HTTP 503 ANSWER_RECEIPT_UNKNOWN /
INDETERMINATE, not proof of a committed result or an instruction to retry.
There is no automatic fallback or replay.

## Own receipt lookup

GET `/api/v1/user/chat/conversations/:id/requests/:requestId` authenticates
the current ordinary user's existing session and initialization proof,
then resolves the exact pair within that user's tenant and account.
HTTP 200 USER_CHAT_LOOKUP for a known turn returns state, conversationId,
turnId, source and failureCode. Only that user's COMPLETED turn includes
the stored answer. All non-COMPLETED states omit answer; a stored
LOCAL_MODEL_NOT_READY failure also includes the existing Arabic message.
A missing or foreign pair returns the identical UNKNOWN projection with no
content or identity. No owner fallback or other account can read the
answer via this route. The lookup is read-only: no allocation, recovery,
model request or replay. It does not return the input or entire history.

## Evidence and next gates

The synthetic actual-app and scoped storage tests cover deterministic
static results, false readiness, normal model configuration with zero
daemon connections, exact flag-off responses, duplicate/invalid tickets,
unknown receipt, own versus foreign lookup, no model/task dispatch, and
real process interruption immediately before and after JSON rename or
SQLite COMMIT. No actual model inference, real-account activation or
platform expansion is claimed. 2C-01C-2 must separately review live
session/attempt fences and termination. OS-enforced readiness, migration,
history recovery, privacy and explicit owner activation remain blocked
until separately accepted.
