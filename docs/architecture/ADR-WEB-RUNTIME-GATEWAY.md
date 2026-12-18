# ADR: Browser Website as a Gateway to a User-Owned Runtime

- **Status:** Accepted direction; local pairing and session-security slice implemented; Runtime API integration remains pending
- **Date:** 2026-12-18
- **Decision owner:** ORIENT maintainer

## Context

ORIENT has a local Runtime and browser interfaces. The product should also be reachable from the public ORIENT website without turning ORIENT into a hosted service that receives or owns a user's private task, memory, or execution data.

The website must therefore be a client of the user's Runtime, not a Runtime host, proxy, or alternate execution authority.

## Decision

1. **The user's Runtime is authoritative.** Planning, tool selection, capability checks, authorization, approvals, execution, persistence, memory, events, recovery, and audit remain inside the Runtime controlled by the user.
2. **The website is a presentation and interaction client.** It may render chat, tasks, memory views, approvals, and execution evidence returned by the Runtime. It may collect user input and send versioned API requests. It must not implement privileged business rules or execute tools itself.
3. **Default connection is same-device and local.** When a user selects “Run ORIENT”, the website attempts to pair with an ORIENT Runtime running on that same device through a loopback-only endpoint. The Runtime is installed and started by the user; opening the public website does not silently install, start, or expose a Runtime.
4. **No cloud relay for private content.** In the local connection mode, prompts, task payloads, memory contents, tool inputs/outputs, credentials, and audit details travel directly between the browser and the user's Runtime. ORIENT website hosting must not proxy, persist, inspect, or log those payloads. Any future optional relay/synchronization mode requires a separate explicit decision and consent contract.
5. **Explicit pairing is mandatory.** The Runtime displays or generates a short-lived, single-use pairing challenge. The user confirms the browser pairing locally. Pairing establishes a narrowly scoped, revocable browser session; it is not owner authentication by itself and must not grant capabilities beyond the authenticated Runtime principal.
6. **The Runtime enforces all authorization.** Every API request is authenticated and authorized by the Runtime. Client-supplied roles, user IDs, tenant IDs, approval state, or capability claims are never trusted. High-risk actions require the existing Runtime approval flow; a website button cannot bypass or manufacture approval.
7. **Local network exposure remains off by default.** The first implementation binds only to loopback. LAN, public-network, and cross-device remote access are separate future capabilities requiring their own threat model, transport security, device enrollment, revocation, and integration evidence.
8. **Use one versioned client contract.** The browser client consumes the same versioned HTTP/event contract as other clients. It negotiates API and capability versions and fails closed on incompatibility, expired sessions, unavailable Runtime, or uncertain connection state.
9. **Offline state is non-authoritative.** Browser storage may hold presentation preferences and explicitly cacheable data only. Pending requests must be visibly pending and idempotent; the client must never present an unconfirmed action as completed.
10. **No mandatory hosted account or paid service for local use.** A user can run the Runtime locally without creating an ORIENT cloud account. Optional identity or synchronization services must remain opt-in and must not be prerequisites for local operation.

## Connection security requirements

The local gateway implementation must, at minimum:

- Bind only to loopback addresses and reject non-loopback Host targets.
- Allow only exact, configured ORIENT website origins; reject wildcard CORS and untrusted origins.
- Validate Origin and Host on every browser-facing request, including WebSocket upgrades if events use WebSockets.
- Use a single-use, short-lived pairing challenge with rate limits, replay protection, and explicit local confirmation.
- Issue short-lived, revocable session credentials with least-privilege scopes; keep secrets out of URLs, browser logs, and persistent website storage.
- Protect state-changing requests against CSRF and cross-origin abuse; enforce request size, timeout, and rate limits.
- Reject DNS-rebinding and malformed authority/forwarding headers; never trust proxy headers on the loopback listener.
- Avoid logging prompts, memory contents, credentials, or tool payloads. Log only privacy-minimized security and operational metadata.
- Provide immediate session revocation and a clear Runtime-side list of paired browsers.
- Treat a compromised website origin as a security risk: pairing must be explicit, sessions revocable, and high-risk approval decisions remain visible and enforceable by the Runtime.

Browser support for access to local network endpoints varies. The implementation must verify current browser permission behavior and provide a clear, safe failure path; it must not weaken the Runtime listener or suggest disabling browser security controls.

## User journey

1. The user opens the ORIENT website.
2. The user selects **Run ORIENT**.
3. The website checks for a compatible local Runtime and reports whether it is reachable; it does not claim ORIENT is running when the check fails.
4. If no browser session exists, the Runtime presents a one-time pairing challenge and the user confirms it locally.
5. The browser negotiates the API/capability version and establishes a scoped session.
6. Chat, tasks, memory, approvals, and execution evidence are read from and written through the Runtime's canonical APIs.
7. The Runtime performs all policy checks and execution. The browser displays the resulting state and evidence.
8. The user can revoke the browser session from the Runtime at any time.

## Explicit non-goals for the first milestone

- Anonymous cloud-hosted Runtime sessions.
- Running a Runtime on ORIENT infrastructure on behalf of a user.
- Uploading local memory or task content to the website host.
- Publicly exposing a user's Runtime or opening router ports.
- LAN/cross-device pairing, remote relay, cloud synchronization, or multi-device conflict resolution.
- Installing or launching background software silently from a web page.
- Duplicating Runtime authorization, approval, task, or memory logic in frontend code.

## Implementation sequence

1. Define and test the versioned Runtime gateway contract and threat model.
2. Implement loopback listener hardening, pairing, browser-session lifecycle, revocation, and security audit events.
3. Add contract and integration tests for origin rejection, Host/DNS-rebinding rejection, replay, expiry, revocation, CSRF, unauthorized principals, and approval enforcement.
4. Add the website connection state machine: unavailable, detected, pairing-required, connected, expired, incompatible, and disconnected.
5. Route chat, tasks, memory, approvals, and event streaming through the shared API contract; remove any client-side assumptions that imply local success.
6. Verify the complete flow in supported browsers and record exact browser/runtime versions and evidence before claiming it is usable.

Each implementation stage is a separate reviewed change. No remote listener or hosted execution path is included implicitly.

## Acceptance invariants

- The website host never receives private Runtime payloads in local mode.
- A browser cannot connect without explicit pairing.
- A non-allowlisted origin cannot read or mutate Runtime state.
- A browser session cannot elevate its principal or bypass Runtime policy.
- High-risk work cannot execute without the Runtime's required approval.
- Revocation takes effect at the Runtime and invalidates subsequent requests.
- Runtime unavailability, version mismatch, or uncertain request outcomes fail closed and are shown honestly.
- The existing local interface and non-browser clients continue to use the same canonical Runtime behavior.

## Implemented security slice

The current implementation provides the local pairing boundary and does not yet proxy chat, task, memory, approval, or execution APIs.

- Configure `ORIENT_BROWSER_RUNTIME_ORIGINS` as a semicolon-separated list of exact HTTPS website origins. Empty configuration disables browser pairing. Wildcards and non-HTTPS origins are rejected.
- `HOST` remains restricted by the existing local bind policy to `127.0.0.1`, `::1`, or `localhost`; the default is `127.0.0.1`. No LAN/public listener or relay is created.
- The Runtime-side approval page is `http://127.0.0.1:<PORT>/runtime/pairing`. Sign in as the Runtime owner and complete any required password change first. All `/browser-runtime/local/*` operations require the active owner session and its CSRF token in addition to a loopback peer and same-origin request.
- The local UI creates a short-lived eight-digit code. The browser submits it to `/browser-runtime/pair/request`; the Runtime UI must approve the pending origin before the browser can retrieve its session.
- Browser sessions are held in Runtime memory, expire after 30 minutes, can be revoked in the Runtime UI, and are also revocable by the paired browser. A Runtime restart invalidates them.
- Browser credentials are sent only in the Authorization header, never in URLs or persistent browser storage. The website client keeps the credential in memory only.
- The gateway accepts only the exact configured Origin, validates the loopback peer and Host/port on each browser API request, rejects forwarding headers, and answers private-network preflight only for the exact allowed origin.
- API version 1 is negotiated before pairing and checked again on session requests. Incompatible clients fail with HTTP 426.
- Audit records contain request metadata only; request bodies and Authorization headers are not included.

The current slice establishes and verifies the secure connection. It does not yet expose Runtime business APIs to the website; that integration is a separate implementation step and must reuse the Runtime's canonical authorization and approval paths.


## Chrome Local Network Access

Use the public ORIENT website over HTTPS. Chrome 142 and later can request Local Network Access before an HTTPS page connects to localhost. Depending on the Chrome version, the browser may present loopback access separately from access to other devices on the local network. ORIENT pairs only with the Runtime on the same device.

A browser permission denial ends the current attempt. The website explains how to retry manually after changing the site's permission if the user chooses to. When the browser does not expose the permission state, a blocked fetch is reported as an unavailable local connection with guidance covering both the permission and the Runtime. All attempts use the same direct loopback address.

Browser permission and Runtime approval are separate decisions. Use the Runtime pairing screen to approve or decline each request. A declined request issues no browser session. A new attempt requires a new one-time code.
