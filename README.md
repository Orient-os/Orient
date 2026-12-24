<p align="center">
  <img src="website/assets/orient-logo.svg" alt="ORIENT logo" width="152">
</p>

<h1 align="center">ORIENT</h1>

<p align="center">
  A governed, local-first personal AI runtime for planning, executing, observing, and recovering work.
</p>

<p align="center">
  <a href="https://github.com/Orient-os/Orient/actions/workflows/strict-ci.yml"><img src="https://github.com/Orient-os/Orient/actions/workflows/strict-ci.yml/badge.svg?branch=main" alt="ORIENT Strict CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933" alt="Node.js 22 or newer">
  <img src="https://img.shields.io/badge/status-pre--release-orange" alt="Pre-release">
</p>

> **Project status:** Pre-release · Active engineering · Local-first.
>
> ORIENT is not a hosted SaaS, a production-ready enterprise service, or a finished cross-device personal assistant. The repository describes the implementation that exists today; passing tests prove only the scenarios they exercise.
>
> **Public landing page:** [ORIENT on GitHub Pages](https://orient-os.github.io/Orient). Open the local app to use the Runtime.
>
> **Workbench preview:** [15-second recording](website-public/assets/workbench-recording.mp4) · [Workbench audit screenshot](website-public/assets/workbench-audit.webp)
>
> ![ORIENT Workbench audit preview](website-public/assets/workbench-audit.webp)

## Quick start

### Requirements

- Node.js **>=22**
- npm
- PostgreSQL for the full test suite or when using PostgreSQL persistence
- Ollama only if you choose the optional local model provider

### Install and check syntax

~~~bash
git clone https://github.com/Orient-os/Orient.git
cd Orient
npm ci
npm run check:syntax
~~~

Before running the full `npm test` suite, follow [Tests and CI](#tests-and-ci) to set up PostgreSQL, Playwright and Chromium, the local test server, and the Linux sandbox.

### First local run

The first owner setup requires a unique bootstrap password of at least 16 characters. Keep it private and do not commit it. First startup rejects the old 10-digit bootstrap password. Update deployment scripts to generate a non-common secret of at least 16 characters. New owner passwords must be at least 16 characters. New user passwords must be at least 15 characters. Both must pass the bundled common-password list. Spaces and pasted input are accepted, and the policy is applied on creation and change. Existing passwords remain valid for sign-in.

Linux, macOS, or Termux:

~~~bash
export ORIENT_OWNER_BOOTSTRAP_PASSWORD='replace-with-a-unique-local-password'
npm start
~~~

Windows PowerShell:

~~~powershell
$env:ORIENT_OWNER_BOOTSTRAP_PASSWORD = 'replace-with-a-unique-local-password'
npm start
~~~

Open these addresses in the same browser:

- Local app landing page: http://127.0.0.1:8080/
- Owner sign-in: http://127.0.0.1:8080/auth?mode=owner
- Owner console: http://127.0.0.1:8080/owner
- Dashboard: http://127.0.0.1:8080/dashboard
- Task workbench: http://127.0.0.1:8080/workbench
- Owner chat: http://127.0.0.1:8080/chat
- Memory: http://127.0.0.1:8080/memory

Sign in as the owner and complete the mandatory first-run password rotation before using owner Runtime operations. The owner password is not generated or logged automatically.

For isolated website-only testing, **npm run start:website-standalone** starts **server.js** without the canonical Runtime task routes. It is not the integrated application.

### Configuration

Common configuration variables read by the current code include:

| Variable | Purpose | Default / behavior |
|---|---|---|
| PORT | HTTP port | 8080 |
| HOST | HTTP bind host | 127.0.0.1; only loopback hosts are accepted |
| ORIENT_PERSISTENCE | Persistence adapter | json |
| ORIENT_PERSISTENCE_PROFILE | Persistence profile | local, or postgres when PostgreSQL mode is selected |
| ORIENT_PERSISTENCE_CAPABILITIES | Required optional persistence capabilities | Empty; optional capabilities remain disabled |
| ORIENT_DATABASE_URL | PostgreSQL connection URL | Required for PostgreSQL mode; DATABASE_URL is accepted as fallback |
| ORIENT_DATABASE_POOL_MAX | PostgreSQL pool maximum | 10 |
| ORIENT_MODEL_PROVIDER | Model provider | none |
| ORIENT_OLLAMA_BASE_URL | Local Ollama endpoint | http://127.0.0.1:11434 |
| ORIENT_OLLAMA_MODEL | Ollama model name | llama3.2:3b |
| ORIENT_OLLAMA_TIMEOUT_MS | Ollama request timeout | 60000 |
| ORIENT_OWNER_BOOTSTRAP_PASSWORD | First-run owner bootstrap secret | Required only when initializing a new owner identity; minimum 16 characters |

Additional runtime limits and persistence tuning options are defined in [src/core/config/index.js](src/core/config/index.js). Never commit secrets or real database credentials.

## Overview

ORIENT is a local-first personal AI Runtime and Personal OS project, currently in pre-release development.

- **Landing-page preview:** illustrative/sample content only; it does not start a Runtime server or load an AI model.
- **Runtime:** runs locally on the user's own device; the public landing page does not host or start it.
- **Local app:** provides owner, chat, workbench, execution dashboard, memory, and account interfaces when the Runtime is started locally.
- **Governance:** authorization and owner approval remain enforced by the Runtime, not by hiding browser controls.
- **Models:** deterministic planning is available without a paid model API; local Ollama is optional.
- **Status:** active engineering, not a hosted SaaS or production-ready enterprise service.

See the [product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md), [architecture documentation](docs/architecture/), and [security threat model](docs/security/THREAT-MODEL.md) for design details and current boundaries.

## Architecture

Detailed architecture, governance boundaries, and project-change controls are maintained in the [architecture documentation](docs/architecture/), [product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md), and [threat model](docs/security/THREAT-MODEL.md). The README intentionally keeps this overview short; consult those documents and the implementation for exact contracts.

## Web application

The public landing page is published at [https://orient-os.github.io/Orient](https://orient-os.github.io/Orient) through GitHub Pages. Its preview uses sample content.

The Runtime-backed web application is a separate local service. Start it on the user's device with the Quick start instructions above; its default listener is **127.0.0.1:8080**.

Phase A browser pairing requires a project-owned HTTPS domain and an already-running local Runtime configured with that exact origin. The shared `github.io` domain is rejected by the Runtime. Phase A covers pairing, connection status, and session revocation. Use the local app for chat, tasks, approvals, and memory. See the [browser pairing guide](https://github.com/Orient-os/Orient/blob/main/docs/architecture/BROWSER-RUNTIME-PAIRING-PHASE-A.md) for setup and browser requirements.

| Path | Purpose | Access boundary |
|---|---|---|
| / | Local app landing page served from `website/index.html` | Public entry point on the local service |
| /auth | Sign-in and account registration | Public entry point on the local service |
| /account | Account and required first-run password-change flow | Authenticated account flow |
| /owner | Owner console, owner metrics, action audit, provider settings and approvals | Owner session required |
| /chat | Owner chat interface backed by the Runtime | Owner session required |
| /workbench | Task workbench backed by the versioned Runtime task API | Owner session required |
| /dashboard | Execution dashboard: execution history, events, approvals, cancellation and resume | Separate from owner metrics; Runtime policy still governs consequential actions |
| /memory | Local memory interface | Served by the local application |

The published landing page is built from [website-public/](website-public/) by [website-public/build.cjs](website-public/build.cjs). The [Public Pages workflow](.github/workflows/public-pages.yml) builds, verifies, and deploys the static artifact.

### Owner metrics are not the execution dashboard

The owner metrics panel is part of **/owner**, not **/dashboard**. It reports aggregate account counts from the account registry, authentication success/failure counts from the authentication activity log, and server errors as a separate count. Each metric has its own stated time window. It does not read executions, tasks, memory, or user devices, and it does not expose account names, email addresses, or account-level details. See [PR #470](https://github.com/Orient-os/Orient/pull/470).

## Runtime and HTTP task interface

The current HTTP surface includes:

- **POST /agent** — submit an input to the canonical agent/runtime path.
- **POST /api/v1/tasks** — create a versioned task with an idempotency key.
- **GET /api/v1/tasks** and **GET /api/v1/tasks/:id** — read bounded task summaries/details.
- **GET /api/v1/tasks/:id/events** — read task events.
- **GET /executions** and **GET /executions/:id** — read execution summaries and status.
- **GET /executions/:id/events** — stream allowlisted persisted events using SSE.
- **GET /approvals/pending** and **GET /executions/:id/approvals** — inspect pending approvals.
- **POST /executions/:id/resume** — request a policy-checked resume/approval continuation.
- **POST /executions/:id/cancel** — request cooperative cancellation.

The owner console also provides owner-scoped chat, profile, audit, approval, execution resume, and cancellation operations. Authentication and authorization are enforced at the server/runtime boundary; hiding a browser control is not an authorization mechanism.

API details and limits can evolve with the implementation. Use the route handlers and tests as the source of truth for exact request/response schemas.

A successful HTTP response means the request was accepted or a response was returned; it does not by itself prove that a downstream action completed successfully. Project audit and proposal are separate from writes: project-controlled commands remain untrusted, and a proposed write does not silently enable test execution. On supported Linux CI hosts, workspace commands are tested with Bubblewrap, AppArmor, and systemd/cgroup controls; this does not prove protection against kernel escapes or equivalent isolation on every developer device.

## Persistence

The configured persistence mode defaults to JSON. The persistence factory currently supports:

- **json** — local JSON-backed persistence.
- **sqlite** — SQLite-backed persistence using Node's built-in **node:sqlite**.
- **postgres** — PostgreSQL-backed persistence using the **pg** dependency.

Select a mode with **ORIENT_PERSISTENCE=json|sqlite|postgres**. PostgreSQL requires **ORIENT_DATABASE_URL** (or **DATABASE_URL**). The configured adapter/profile is checked against the persistence manifest and required guarantees before adapter initialization. Optional capabilities are not enabled merely because an adapter supports them.

**ORIENT_PERSISTENCE_CAPABILITIES** accepts a comma-separated list of explicitly requested capabilities, including:

- **workflow.durable**
- **workflow.ephemeral**
- **approval.durable**
- **execution.resumeLease**
- **worker.fencing**
- **execution.cancellation**

If the selected adapter/profile cannot satisfy a requested capability or required guarantee, startup fails closed. See the persistence contracts and architecture documents under [docs/architecture/](docs/architecture/).

JSON is intended for local-first use and development; do not represent it as a high-throughput multi-tenant database. PostgreSQL integration tests exercise selected persistence and role-provisioning behaviors, not every possible production workload or failure mode.

## Model provider

The default model provider is **none**. ORIENT can use deterministic planning without requiring a paid model API.

An optional local Ollama provider is available in the code. Its default configuration is:

- **ORIENT_MODEL_PROVIDER=ollama**
- **ORIENT_OLLAMA_BASE_URL=http://127.0.0.1:11434**
- **ORIENT_OLLAMA_MODEL=llama3.2:3b**
- **ORIENT_OLLAMA_TIMEOUT_MS=60000**

The Ollama adapter rejects non-loopback base URLs. Install and run Ollama separately if you choose to use it; it is not an npm dependency and is not bundled with ORIENT. Model output remains untrusted input and is subject to Runtime plan validation and tool authorization.

## CLI

The **orient** CLI is a thin authenticated client of the existing Runtime API; it is not a second task engine. The [agent action audit guide](docs/security/AGENT-ACTION-AUDIT.md) describes owner access, verification, export and retention.

~~~bash
npm run orient -- --help
npm run orient -- login
npm run orient -- tasks list
npm run orient -- task show TASK_ID
npm run orient -- task create "audit this project"
npm run orient -- logout
~~~

For the append-only agent action ledger, use **orient-action-audit** to verify, export, or create/verify an external checkpoint. The ledger records action metadata and outcomes, not raw task or file contents. See the [agent action audit guide](docs/security/AGENT-ACTION-AUDIT.md) and [PR #481](https://github.com/Orient-os/Orient/pull/481).

~~~bash
npm run --silent orient-action-audit -- verify
npm run --silent orient-action-audit -- export > /protected/archive/agent-actions.jsonl
npm run --silent orient-action-audit -- checkpoint > /protected/archive/agent-actions-checkpoint.json
npm run --silent orient-action-audit -- verify --checkpoint /protected/archive/agent-actions-checkpoint.json
~~~

The CLI uses **ORIENT_URL** to select the server origin (default **http://127.0.0.1:8080**). It stores an expiring owner session and CSRF token in **~/.orient/cli-session.json** with restrictive file permissions. Treat this file as a credential. Remote origins require HTTPS; plain HTTP is accepted only for loopback development.

## Android companion

The Android project is a Kotlin/Jetpack Compose companion app (**android/**). The current app can:

- Authenticate to the ORIENT service on the **same Android device** through its loopback address.
- Require the owner to rotate the initial password before Runtime use.
- Submit a task to **/agent**, list tasks, and inspect task/execution information.
- Open the system dialer with a number for the user to review and place a call manually.

The Android client keeps session material in memory; it does not persist the owner session as a long-lived local credential. The app currently declares the Internet permission only. Contact lookup by number has helper/UI code, but the manifest does not declare READ_CONTACTS, so address-book lookup is not available in the current app. Dialer handoff is distinct from calling automatically; the Android CI build is not proof of behavior on a physical device. It does **not** automatically detect incoming calls, record calls, send messages, run a background agent, or provide a complete set of Android device adapters. A visible Android project is not proof of those planned integrations.

Build and run its current unit tests from the Android directory:

~~~bash
cd android
gradle --no-daemon testDebugUnitTest assembleDebug
~~~

Strict CI uses Gradle 9.6 and JDK 17 for the Android unit-test and debug-APK job. The project currently targets Android SDK 36 and has a minimum SDK of 26.

## Security and operational boundaries

- The HTTP service binds to loopback by default and rejects wildcard/remote bind hosts. It is a local development service, not a public internet server.
- Do not expose it through a reverse proxy, tunnel, LAN bind, or public host without a separately reviewed HTTPS, authentication/session persistence, authorization, and operational boundary.
- Owner-changing requests use origin and CSRF checks. Owner and public-user identities are separate.
- Project inputs, files, tool arguments, and model output are untrusted. Runtime policy and authorization remain authoritative.
- The Linux CI sandbox proves only the tested CI environment and controls. macOS/Windows do not receive equivalent OS-level isolation from these tests; the optional unsandboxed compatibility mode must not be used for untrusted or multi-user workloads.
- Local file permissions do not protect against another process running as the same OS user or a compromised host.
- CodeQL, secret scanning, and automated tests do not constitute an external security audit or certification.

See [SECURITY.md](SECURITY.md) and [docs/security/THREAT-MODEL.md](docs/security/THREAT-MODEL.md) before using ORIENT with sensitive data.

## What is not yet delivered or proven

The following must not be inferred from the current codebase or a green CI run:

- A hosted public service, production-ready multi-user deployment, or production-scale capacity.
- A supported installer and release/upgrade/rollback lifecycle for non-developers.
- A complete phone/tablet/desktop synchronized personal assistant with background execution and full device adapters.
- End-to-end integrations for messaging, bookings, email, or other external personal workflows.
- A supported, user-facing backup/export and restore workflow for local user data.
- Comprehensive memory deletion, corruption recovery, and retrieval-quality guarantees.
- Multi-host worker orchestration or guarantees beyond the configured persistence adapter/profile and tested environment.
- Manual acceptance on every physical Android device, browser, or desktop platform.

The current implementation and test evidence should be evaluated capability by capability. The roadmap is not a statement that these items have shipped.

## Tests and CI

The full `npm test` suite runs unit, integration, and browser tests. It needs the environment configured by the **Full Repository Test Suite** job in [Strict CI](.github/workflows/strict-ci.yml). That job uses Node 24 on Ubuntu 24.04 with PostgreSQL 17.

1. Run `npm ci`, then install the pinned browser dependencies with `npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund playwright@1.55.0` and `npx playwright install --with-deps chromium`.
2. Start PostgreSQL and export `DATABASE_URL` pointing to a disposable test database. The integration tests write to it even when the Runtime test server uses JSON. The separate role-provisioning checks also require `ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION=1`; follow the dedicated CI job for those checks.
3. Set up Bubblewrap (`bwrap`), the AppArmor profile, and a working systemd user session with cgroup v2 CPU, memory, and PID controllers. Strict CI shows the package installation, profile configuration, and quota check used by the sandbox tests.
4. Start `node app.js` with `HOST=127.0.0.1`, `PORT=8080`, and `ORIENT_PERSISTENCE=json`. Export `ORIENT_DATA_DIR` pointing to a fresh temporary directory and `ORIENT_OWNER_BOOTSTRAP_PASSWORD` containing a newly generated test password of at least 15 characters. The browser test rotates that password, so use a fresh test server and data directory for each run.
5. Confirm that `http://127.0.0.1:8080/auth` responds successfully. From a shell with the same test environment, including the bootstrap password and data directory, run `ORIENT_BASE_URL=http://127.0.0.1:8080 npm test`. Stop the test server and remove its temporary data directory afterward.

The repository's GitHub workflows currently include:

- **Strict CI:** Node 22/24 unit and architecture tests, static safety checks, PostgreSQL integration, full repository suite, and Android unit tests/debug APK.
- **Website Browser Acceptance:** runs Playwright/Chromium checks for owner first-run/authentication flows and English/Arabic mobile website branding.
- **Public Pages:** builds the public site from `website-public/`, checks links, localization, and public-only output, and publishes the verified artifact from `main`.
- **CodeQL:** static code analysis.
- **Secret Scanning:** Gitleaks-based secret detection.
- **SonarCloud PR diagnostics:** pull-request diagnostic reporting.

CI results are tied to the exact commit SHA. A green run on an earlier commit does not validate a later commit. Browser automation does not replace manual device acceptance.

## Repository map

| Path | Responsibility |
|---|---|
| app.js | Integrated application composition and Runtime startup |
| server.js | Website, owner identity, and account HTTP server |
| src/core/runtime/ | Canonical Runtime lifecycle, execution, persistence, shutdown, and recovery coordination |
| src/core/agent/ | Agent registry/orchestration, capabilities, policy, authorization, approvals, Project Builder |
| src/core/planning/ | Planning graph, plan validation, replanning |
| src/application/ | Application-level use cases and services |
| src/domain/ | Domain model and business rules |
| src/infrastructure/persistence/ | JSON, SQLite, PostgreSQL adapters and contracts |
| src/infrastructure/model/ | Model-provider implementations |
| src/interfaces/http/ | Runtime HTTP server, routes, dashboard, chat, workbench, and memory interface at `/memory` |
| bin/orient.js | Runtime CLI |
| website/ | Local web app pages and assets, including `website/index.html` served at `/` |
| website-public/ | GitHub Pages source, build script, and public assets |
| android/ | Kotlin/Compose Android companion |
| test/unit/ | Unit and architecture tests |
| test/integration/ | Runtime, persistence, HTTP, authorization, recovery and Project Builder proofs |
| test/browser/ | Chromium browser acceptance tests |
| docs/architecture/ | Architecture decisions and contracts |
| docs/operations/ | Runbooks, dashboard/workbench contracts and acceptance checklists |
| docs/security/ | Threat model and security design |
| docs/product/ | Product contract and staged product direction |
| AGENT.md | Engineering constitution and change discipline |

## Project documentation

- [Product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md)
- [Cross-platform product contract](docs/architecture/cross-platform-product-contract.md)
- [Dashboard and control-plane contract](docs/operations/DASHBOARD-CONTROL-PLANE.md)
- [Task workbench guide](docs/operations/TASK-WORKBENCH.md)
- [First-user local acceptance](docs/operations/FIRST-USER-ACCEPTANCE.md)
- [Threat model](docs/security/THREAT-MODEL.md)
- [Security policy](SECURITY.md)
- [Contribution guide](CONTRIBUTING.md)
- [Engineering constitution](AGENT.md)

## User data deletion

ORIENT has an owner-approved user-data deletion path with interruption recovery and explicit resume/abort handling. Apply, resume, and abort are **Linux-only**. The operation performs **logical deletion**, not secure media erasure; backups, replication archives, external systems, user-created workspace files, and residual storage blocks are outside its verified scope. Review the [user data deletion guide](docs/security/USER-DATA-DELETION.md) and [PR #484](https://github.com/Orient-os/Orient/pull/484) before use. The guide's remaining reclamation and scope limitations still apply.

## Contact

Use [GitHub Issues](https://github.com/Orient-os/Orient/issues) for public project questions and bug reports. Follow [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Contributing

Read **AGENT.md** and [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Inspect the current implementation and tests first, keep changes focused, define failure cases, and report the exact checks actually run. Do not add secrets, personal data, runtime state, or generated audit bundles.

## License

ORIENT is licensed under the [MIT License](LICENSE). The license applies to the repository's original code and documentation; third-party components remain subject to their own licenses. The **private: true** package setting prevents accidental npm publication; it does not make this GitHub repository private.
