# 2B2-01A: isolated in-memory BYOK admission (internal, not activated)

The user chose a local-first assistant and optional user-authorized remote
models, with the user's own key. This slice adds an **inert internal contract
only**. It does not invoke, select, download or configure a real model; no
credentials are collected from a real user, and no external text is sent.
There is no HTTP, UI, session, account, persistence, Runtime, classifier,
local guard, global provider vault/router, learning, or storage wiring.
No new dependency or existing authorization/persistence change is made.

## Identity and selection

Instantiate one scoped-grants library per future canonical Runtime. Only
issued ordinary-user persistence principals are accepted; owner, forged,
other-tenant, other-user and other-session principal/capability combinations
must not gain another scope's credential or consent. Repositories and sessions
will be authenticated by the later reviewed composition; this module cannot
verify an actual login or cookie.

A scoped credential belongs to the exact tuple tenant, user, provider and
session. Provider, model, catalog endpoint origin, and prior-history selection
(`CURRENT_ONLY` or `COMPLETED_HISTORY`) must be explicit in the consent.
This first contract reads the immutable existing provider catalog and only
accepts each catalog entry's explicitly selected default model identifier
(not a default substituted for missing input). No arbitrary model or URL,
client-selected origin, global provider-key lookup, automatic remote
selection, or fallback. Syntax/catalog acceptance does not establish model
availability, price or a valid provider account. The later transport and model
readiness contracts are required before any dispatch.

`setKey` accepts 16–512 characters from ASCII A–Z, a–z, 0–9, and
period, underscore, tilde, plus, slash, equals and hyphen. No whitespace,
control characters, Unicode, coercion, trimming or normalization. Invalid
syntax returns only INVALID_PROVIDER_KEY; it makes no request and does not
prove an upstream key is valid. A syntactically valid replacement invalidates
consent and old leases. Key material is copied into a bounded owned Buffer
and never returned by status, errors, receipts or the opaque lease. Best
effort wipe on revoke, rotation, logout, disable and shutdown (owned buffer
only; JS strings, process memory or future transport copies are not guaranteed
securely erased). No persisted keys, ambient credentials, logging or key echo.
There is deliberately **no secret getter or outbound adapter consumer**.
Future transport integration must receive its own approved design and tests.

## Scoped consent and lease

Grant consent explicitly for one current key and the exact selection in one
session. Each new grant invalidates older leases even for the same selection.
A lease is a frozen empty object with internal identity, not a serializable
bearer token or public request ID. It lasts at most 60 seconds, binds the exact
key and consent generations, and is one-use. Before claiming, the library
checks the currently issued scope and matching unreplaced consent/key entry.
A valid lease is consumed even if admission is refused; a foreign or forged
claim cannot consume it. A claim consumes one abstract outbound attempt, but
returns only a bounded code and does **not** dispatch a request or expose a
key. The reviewed future transport must atomically place admission at its
dispatch boundary, verify local classifier/uncertainty, authentic consent
and enforced egress, and report transmission status honestly. This module is
not authority to execute a remote operation by itself.

Revoke removes a single scoped key, grant and leases. Logout fences the
specified session across its providers; disable fences the entire tenant/user
across sessions and providers. The stronger user fence subsumes that user's
session fences, without an asynchronous gap. New credential writes from known
blocked sessions/users are refused. A previously logged-out session cannot
disable a different live session of the same user. Shutdown wipes all entries, removes
leases, closes admission. Maximum 256 key entries, 256 outstanding leases
(two per credential scope), 256 combined logout/disable tombstones; expired
leases are pruned on clock-checked calls. Entry/lease capacity refuses without
evicting another scope. If the fence registry cannot safely retain another
tombstone, close this BYOK instance and wipe all owned credentials rather than
silently re-enable a revoked session; this deliberately prefers safety to
availability, requires future controlled restart/re-authentication, and must
not be treated as permission to restart a user's system. Runtime session
lifecycle must be integrated and tested before activation.

## Outbound admission budget

The approved engineering caps are 6 attempts per rolling minute and 30 per
rolling hour for tenant/user **aggregated across provider and session**, and
12 per rolling minute and 60 per rolling hour for the Runtime. There is no
queue, sleep, retry or refund. Admission increments only at a correctly scoped
one-use lease claim; it cannot be reset by logout, provider rotation, key
rotation or a new grant. Upshot for the future actual transport: once it
initiates a dispatch attempt, charge it even if cancellation, transport
uncertainty or 401 follows, never retry. A future independent transport must
not treat this library's admission as a successful send. Its upstream 401
evidence must distinguish a request actually sent from unknown transmission.

At capacity, REMOTE_RATE_LIMITED includes the ceiling seconds until all
applicable rolling windows allow another attempt. User-visible copy and
Retry-After are for 2C, not added here. Reject instead of waiting or queuing.
Attempt histories are bounded to 30 per tenant/user and 60 Runtime-wide;
expired entries are pruned, rejected scopes do not allocate a new registry
entry, and at most 256 active user buckets are supported. Timing uses trusted
monotonic milliseconds, not client input or wall-clock time; invalid,
backward or unrepresentable clock closes the gate. If the rate gate fails
closed during claim, the credential library closes/wipes too. Status counts
are internal aggregate snapshots, not externally exposed telemetry or user
IDs. Restart loses memory-only counters as well as credentials and consent,
so these limits are **not a durable monetary cap**. No provider price, token
cost or maximum bill is inferred from this contract.

## Required later gates

No automatic remote fallback or suggestion on local readiness failure.
Separate local structured ABSTAIN/UNCERTAIN and explicit verification can
lead to an external **offer** only, never an automatic request. Local
classifier, enforced local egress, managed daemon, pinned installed model,
backend cache/log/dump and context/cold-start proof remain future gates.
Remote egress is separately limited to the verified catalog origin, with
no redirects, failover, or tools. Any real local inference, model
installation, external credential/text/paid request or external test requires
the relevant specific authorization. The user's default personal learning
requirement remains a separate privacy/deletion-reviewed feature, local and
per-user only; no learning/training code here.

2C must separately authenticate/initialize each user, reconcile safely,
maintain in-flight caps and typed result/lookup, fence logout/deletion,
and disclose what remote text actually leaves. PostgreSQL ordinary-user
task HTTP access is currently explicitly disabled (401); direct repository
isolation proof is not HTTP support. Resolve PG support via separate reviewed
authorization/isolation evidence or state it unsupported before 2C release.
No change to existing user history, 254-message UX or context selection here.

## Test evidence

```sh
node --test --test-reporter=tap test/unit/core/answer-only/byok/*.test.js
```

Synthetic key/principal fixtures only: identity boundaries, model/origin and
context binding, malformed selection/API validation, key wipe/echo canaries,
lease one-use and expiry, rotation/revoke/logout/disable/shutdown fences,
bounded capacity, rolling caps and Retry-After, user budget across sessions,
clock refusal, zero network/logging spies. The canary detector is tested with
deliberate synthetic raw/encoded/hashed leaks in status, receipt, error and log;
network spies themselves are tested with mocked invocations that cannot connect.
Owned buffers are observed before and after wipe, not a whole-process memory scan.
Individual temporary local mutations of core guarantees must fail their tests
and be restored before review. This proves the internal
contract only; no real provider request, successful key authentication,
network isolation or device performance is established.
