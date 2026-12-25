# 2C-01A — ordinary-user session ingress only (not activated)

Historical scope of 2C-01A; see [2C-01B](USER-CHAT-2C-01B.md) for the later, separately reviewed inert turn contract.

This is a narrow authentication/bootstrap slice, not a chat or model
feature. ORIENT_ANSWER_ONLY_ENABLED defaults to literal 0. The app supplies
one composition option only if it is 1, native Linux and JSON/SQLite.
With flag 0, no new handler is loaded or registered. The reserved
/api/v1/user/chat namespace returns one uniform 404 from the negative gate,
before general authentication/owner handling. Unknown paths including
/lookup and /turns remain 404 even with the flag on; no fake lookup state.
Existing /user/chat, task reads, website auth, owner routes and Runtime are
unchanged. PostgreSQL, Windows native, remote browser gateways, stores,
models, keys, external requests and real-user chat activation are out of
scope.

## Exact read-only route

Only GET /api/v1/user/chat/session is registered when enabled with an
existing trusted ordinary-user resolver and owner authentication configured.
POST and other methods to this exact enabled path are rejected (Allow: GET).
No production mutation endpoint. Literal request target only: no query,
absolute or normalized alternate path, or body. Reject unexpected host,
forwarding headers, non-loopback peer, conflicting Origin/Sec-Fetch-Site
or duplicate security headers. Use the existing local-runtime origin policy.
No CORS. The exact ordinary-user cookie must occur once and have the
server-generated token syntax; reject owner cookie (even invalid), mixed,
duplicate and malformed cookies. The current website resolver verifies
actual account status and expiry. Issue an internal persistence principal
from trusted tenant configuration and authenticated server user/session;
no client-supplied identity, owner fallback or downstream Runtime call.

Success exposes only apiVersion, USER_CHAT_SESSION_OK, process-local
HMAC sessionTag, server-issued session CSRF token, stage AUTH_ONLY and
answerReady:false. That tag is a stale-session binding, not authorization.
No raw session/user/tenant ID or bearer, no claim local/provider readiness.
Response no-store/no-referrer/nosniff; audit uses the new namespace's
collapsed route template (existing unmatched template), omits user-agent,
no body/query/identity. Existing aggregate audit behavior is otherwise
unchanged. Uniform disabled-family 404 takes the same branch regardless
of candidate path/method and invokes no feature/auth handler; this is not
a promise of numerically identical network response times.

## Independent mutation guard (no registered POST)

A future mutation can reuse the internal guard after explicit review.
Only accepted same-origin local mutation methods with JSON; bounded
4 KiB receive, 5-second absolute deadline, fatal UTF-8 decoding of combined
chunks (not per-chunk decoding). Reject invalid/framing/oversize type,
body or origin; future HTTP caller must close the request on rejection.
Authenticate the actual current session **after** the bounded body
arrives, recheck origin and verify exact session tag and CSRF with
constant-time comparison. A revoked/replaced session cannot authorize
a body that was already arriving. Return the verified internal principal
and bounded decoded text to a trusted future handler only; that handler
must independently validate the exact operation schema including ambiguous
JSON/duplicate keys before doing any work. No fake POST or state writes
in this slice. Actual lookup, UNKNOWN, durable history and full revocation
lifecycle hooks await later reviewed slices.

## Acceptance

`node --test --test-reporter=tap test/unit/interfaces/http/user-answer-session.test.js test/integration/user-answer-session.integration.test.js test/unit/interfaces/http/user-chat-access.test.js`

Synthetic actual local HTTP, plus disposable real app startups JSON/SQLite
with flags 0 and 1. Two ordinary users, real owner login, password rotation,
logout, server-side expiry, flag off require cache absence, owner/mixed/
duplicate cookies and headers, exact origin/host/target, zero auth or
downstream work on disabled/unknown namespace, session token isolation and
only GET. Independent HTTP harness tests CSRF after bounded body, split
Arabic UTF-8, revoked during body arrival, wrong tag/CSRF, invalid UTF-8,
oversize, media type, origin, absolute timeout. Existing readonly and
owner-route tests remain unchanged. No conversation store is opened; no
task, memory, model, provider request or actual real-user operation.
