# 2B2-03 — fixed native OpenAI HTTPS wire (internal, local TLS evidence only)

The scoped BYOK grant/projection from #541 gains a separate native HTTPS
wire. No Runtime/account/UI/provider activation, no actual provider key,
request, model inference, learning or external text in this slice. Local
TLS acceptance is not proof that a real provider account/model works or
that ORIENT has enforced OS egress isolation. The existing generic provider
router and rate caps remain unchanged.

## Fixed destination and network

The production wrapper accepts no override parameters: it binds native
HTTPS and a new cancellable DNS resolver to a trusted internal dependency
factory. Only the OpenAI catalog endpoint/model is allowed: HTTPS
api.openai.com:443, POST /v1/chat/completions, no query/fragment or user
endpoint, no redirect/fallback/retry/proxy or streaming. The canonical
projection is validated but the original UTF-8 body is sent byte-for-byte.
Request <=64 KiB, exact selection; Authorization, Content-Type, Accept and
protocol-required Host/Content-Length/Connection only, no identity headers
or User-Agent. Do not infer provider account/model availability.

Resolve only A records for the fixed hostname. Reject empty, malformed,
mixed public/nonpublic, >16 addresses, IPv6 and all conservatively blocked
special-purpose IPv4 ranges (IANA special-purpose registry plus multicast
and reserved). Select the first verified address, supply the pinned lookup
callback (single or all form); no secondary resolution or alternate-address
retry. Explicit family:4, autoSelectFamily:false, SNI and certificate
hostname api.openai.com, rejectUnauthorized:true, TLS >=1.2,
checkServerIdentity, agent:false (one-shot agent, not the global proxy
agent), no custom CA in production, maximum response headers 16 KiB.
Do not call request.end until the authorized TLS socket matches the
verified peer address/family. No environment proxy settings are read.
Address pinning and TLS are client-side controls, not a global egress proof.

The internal dependency seam exists for local-only tests, not an app or
client option. Tests inject a mock resolver and request primitive at that
module boundary, assert the exact options and pinned lookup, then use
native HTTPS on loopback with a test-only CA/port/lookup and peer verifier.
No global monkey-patch of HTTPS, production exception for loopback or
test CA, or actual public resolution. A default peer-verifier test rejects
a different real local TLS address with zero HTTP handler invocations.
Synthetic private keys/certificates are generated in a disposable
directory by OpenSSL; no private key is checked in. Verify valid,
untrusted, wrong-host and expired certificates using actual local TLS.

## Credential, budget and response

The wire is non-async at entry; it copies the bounded authorization Buffer
synchronously before the caller returns and wipes its original. Wipe the
adapter-owned copy after constructing the header or on all terminal paths.
JS strings and native/downstream copies cannot be guaranteed erased.
No raw error, body, URL query or headers in logs or diagnostics.

The scope dispatcher accepts trusted internal coordinator deadline/signal,
caps the deadline at its existing 30-second maximum, and refuses before
wire if expired or cancelled. It forwards the remaining absolute monotonic
deadline. DNS/TCP/TLS share a connection timer <=10 seconds and no later
than that absolute deadline; reads share the remaining total deadline,
including partial responses. Cancel DNS on expiry/abort and destroy
request, response and socket on all terminal paths; no late answer/retry.
Admission remains one charged attempt (including refused DNS), no refund
or monetary guarantee. The coordinator is not yet composed with this
wire.

A final HTTP response after local request finish produces SENT; Node
finish proves local operating-system handoff, not that the upstream
application received or processed every byte. A normal 401 is one SENT
attempt with REMOTE_AUTH_FAILED; 429 maps to REMOTE_PROVIDER_RATE_LIMITED,
distinct from local REMOTE_RATE_LIMITED; 3xx/5xx or other non-200 statuses
are failure SENT with no follow-up. Do not read or expose non-200 bodies.
An early response before local finish is UNKNOWN. UNKNOWN means we
cannot confirm transmission; the future UI must say so without reassuring
the user that no text left. NOT_DISPATCHED is used only when the trusted
wire can attest it refused before native HTTPS initiation (such as
invalid packet, DNS denial, pre-request cancellation or timeout).
Native initiation errors, TLS failures, uncertain read/abort and lost
receipts are conservative UNKNOWN. No automatic replay.

200 must be complete, identity-encoded UTF-8 JSON, declared and observed
body <=1 MiB; reject malformed/duplicate-key JSON (bounded depth/token
scan), wrong content type, compression, differing model, more than one
choice, non-stop or non-text response, unsolicited tool_calls/function_call,
non-null refusal or oversized/empty answer. Invalid response after
verified finish and final status becomes provider failure SENT.
Only normalized status/text returns to the existing scoped grants; the
existing scope fence and credential-canary filter still control release.

## Acceptance and limits

`node --test --test-reporter=tap test/unit/infrastructure/byok-https-wire.test.js test/unit/core/answer-only/byok/*.test.js`

Use disposable local certificates and synthetic keys/text only. Assert
fixed literal native options (including agent:false and certificate
verification), exact local received bytes and Authorization, denied DNS
including mixed results, pinned address, no proxy/redirect/fallback,
401/429/5xx, duplicate JSON/tool refusal, cap, cancellation of stalled
DNS/TLS/partial read, socket closure, late outcome fence, header copy
before caller wipe, own buffer wipe in success/failure/timeout/cancel.
No global HTTPS mock or real external test request. TLS validation proves
only the local server path under the test harness. Real provider testing
is 2B2-04 and requires separate direct owner approval.
