# Browser Runtime pairing, Phase A

The public Pages artifact contains the English and Arabic Connect pages. They contact the local Runtime directly at `http://127.0.0.1:8080`. Set `ORIENT_BROWSER_RUNTIME_ORIGIN=https://your-domain.example` with the placeholder replaced by the project's actual, registered HTTPS domain (scheme and host, with an optional port and no path). Pairing stays disabled when the setting is unset. The deployment must use a domain owned and controlled by the project. Rejecting the shared `github.io` and `is-a.dev` domains is one part of this requirement. The code cannot verify domain ownership. The operator must verify ownership before configuring the origin. The public site's canonical URL setting controls links and metadata only.

For pairing, `HOST` must be exactly `127.0.0.1`. Setting `HOST=localhost` blocks activation. The pairing port is fixed at `8080`.

## Local authorization and sessions

- Sign in locally as the account that will be paired and open `http://127.0.0.1:8080/runtime/pairing`. That account creates the six-digit code and approves the connection. The public page never accepts an account password or selects a role. A code expires after five minutes and the Runtime consumes it synchronously once. The subsequent approval request expires after two minutes.
- The Runtime signs session credentials with its in-process key. A session expires after 24 hours and stores the originating account and role on the Runtime. The website holds the credential only in page memory. Reloading requires a new code. Restarting the Runtime invalidates the key and all sessions.
- Users can inspect or revoke only their own sessions. The owner can see session metadata and revoke sessions across accounts in the current tenant. Session metadata deliberately has no account identifier. The owner can revoke a session without knowing which account it belongs to. Metadata also excludes codes, credentials and user content. The owner cannot approve a pairing for a user. Disabling a user or changing an account's password invalidates that account's browser sessions, pending pairings and codes. The local pairing page is Arabic-only in Phase A. The public Connect pages are available in English and Arabic.
- The phase exposes connection status and revocation only. Paired tokens do not authenticate existing owner, chat, task or memory routes.

## Network policy and evidence

The Runtime validates the socket peer, loopback Host and exact browser Origin before allowing a request. CORS is credentialless. The client uses `credentials: 'omit'`, the Runtime omits `Access-Control-Allow-Credentials`, and the fixed session endpoint allows the Authorization header. Preflight is limited to the routes and requested methods/headers in the pairing protocol. A validated request with `Access-Control-Request-Private-Network: true` receives the PNA allow header. This header does not grant a browser's Local Network Access permission. Denials, successful pairings and explicit or account-triggered session revocations enter the action ledger with fixed event metadata.

Browser pairing may be disabled on this Runtime. When `ORIENT_BROWSER_RUNTIME_ORIGIN` is unset, the version endpoint grants neither CORS nor private-network access on GET or OPTIONS. The public Connect page uses a single connection-failure message. Open the local pairing page to see whether pairing is disabled.

Before publishing a supported-browser claim, test the deployed HTTPS domain with native Chrome and Safari on the same machine as the Runtime. Record the site commit, browser/OS versions and redacted results for permission granted/denied, Runtime stopped, pairing refused, wrong/expired code, incompatible version, successful pairing and revocation. Verify network destinations in browser tools. Production acceptance requires the dedicated Pages hostname and actual browser permission flow. Local Chromium layout tests and HTTP protocol tests do not replace that gate.
