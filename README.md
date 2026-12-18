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

## What ORIENT is

ORIENT is a local-first personal AI runtime and set of clients. Its central design rule is that clients do not independently execute privileged work: planning, capability checks, authorization, approvals, tool execution, persistence, events, and recovery are coordinated through one canonical Runtime.

The repository currently contains:

- A Node.js Runtime with agent orchestration, planning, tool registration, capability governance, authorization, approvals, execution state, and recovery coordination.
- A local HTTP application with a bilingual public landing page, authentication/account pages, owner console, chat, task workbench, memory interface, and execution dashboard.
- JSON, SQLite, and PostgreSQL persistence adapters, with optional persistence capabilities validated against adapter contracts.
- A command-line client for owner-authenticated task operations.
- An Android companion application for connecting to the ORIENT service running on the **same Android device**, submitting tasks, viewing task/execution data, and using limited local phone tools.
- Automated unit, architecture, integration, browser, Android, static-safety, CodeQL, and secret-scanning workflows.

## Current implementation at a glance

| Area | Present in the repository | Important boundary |
|---|---|---|
| Runtime and agents | Canonical runtime, agent registry/orchestrator, planning, validation, execution coordination, observation, recovery | A component existing in source does not prove every end-to-end workflow |
| Tool governance | Capability registry/policy, authorization checks, risk-aware approval service | High-risk actions remain subject to runtime authorization and owner approval |
| Project audit and changes | Project discovery, read-only audit, change proposals, bounded workspace operations, verification and operation receipts | Writes are separate from audit/proposal and require the applicable policy/approval gates |
| Memory | Memory services, access policy, audit records, JSON/SQLite/PostgreSQL-backed paths | Retrieval quality, deletion, corruption recovery, and every lifecycle case are not all proven end to end |
| Web interfaces | Landing page, auth/account, owner console, chat, workbench, memory, dashboard | Local development interface; not a public hosted deployment |
| Persistence | JSON default; SQLite and PostgreSQL adapters | Optional guarantees are opt-in and adapter/profile-specific |
| Model planning | Deterministic default planner; optional local Ollama provider and model router | Ollama availability and model quality depend on the local installation |
| Android | Kotlin/Jetpack Compose companion, owner session, task operations, local contact lookup and dialer handoff | Not a background phone agent; no automatic call detection or call recording |
| Operations | CLI, CI workflows, integration evidence, local runbooks | No supported non-developer installer, backup/restore workflow, or production deployment lifecycle yet |

Product intent and staged goals are described in [the product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md). Treat roadmap documents as direction, not evidence that a capability has shipped; verify current behavior against implementation and tests.

## Architecture

The main application composition is in **app.js**. The major responsibilities are separated as follows:

1. **Interfaces** accept local HTTP, browser, and CLI requests.
2. **Application services** coordinate memory, planning, and agent/task use cases.
3. **Canonical Runtime** coordinates request execution, agent invocation, workflow execution, persistence, shutdown, and recovery.
4. **Governance services** validate plans, resolve registered tools/capabilities, enforce policy and authorization, and validate owner approvals.
5. **Infrastructure adapters** provide persistence, model-provider access, local workspace operations, and event storage.
6. **Clients** display server-owned state; they do not become a second privileged execution engine.

A typical governed task follows this path:

~~~text
Client → HTTP/CLI adapter → Runtime → plan validation
       → capability/policy authorization → approval when required
       → tool execution → persisted state/events → observed result
~~~

An HTTP success response means the request was accepted or a response was returned; it does not by itself prove that a downstream action completed successfully.

### Project audit and changes

The Project Builder path includes project discovery, audit results, proposal generation/validation, implementation planning, build-policy gates, workspace modification, command execution, verification, and operation receipts. Read-only audit and proposal are distinct from execution. Project-controlled commands are not automatically trusted, and test execution is not silently enabled by a proposed write.

On supported Linux CI hosts, workspace command execution is tested with OS isolation and resource controls (Bubblewrap, AppArmor, and systemd/cgroup controls). These checks do not establish protection against kernel escapes or prove equivalent OS isolation on every developer device.

## Web application

Start the integrated local application with **npm start** or **npm run start:web**. The default listener is **127.0.0.1:8080**.

| Path | Purpose | Access boundary |
|---|---|---|
| / | English/Arabic public landing page with RTL support | Public local page |
| /auth | Sign-in and account registration | Public entry point |
| /account | Account and required first-run password-change flow | Authenticated account flow |
| /owner | Owner console | Owner session required |
| /chat | Owner chat interface backed by the Runtime | Owner session required |
| /workbench | Task workbench backed by the versioned Runtime task API | Owner session required |
| /dashboard | Execution dashboard, history, event stream, approvals, cancellation and resume controls | Local HTTP interface; consequential actions are still checked by Runtime policy |
| /memory | Local memory interface | Served by the local application |

The landing page source is [website/index.html](website/index.html). Its shared brand mark is [website/assets/orient-logo.svg](website/assets/orient-logo.svg). The website source supports English and Arabic presentation; no public deployment URL is claimed.

The dashboard reads tenant-scoped execution summaries and events, uses a bounded Server-Sent Events replay window, and exposes explicit approval and cooperative cancellation actions. It has a CSS fallback when WebGL is unavailable. See [the dashboard and control-plane contract](docs/operations/DASHBOARD-CONTROL-PLANE.md).

The workbench submits tasks through the canonical Runtime API. Selecting a preset only fills the form; it does not submit or execute a task. Read-only audit, proposal-only analysis, and owner-approved project changes are separate paths. See [the task workbench guide](docs/operations/TASK-WORKBENCH.md).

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

## Quick start

### Requirements

- Node.js **>=22**
- npm
- PostgreSQL only if you choose PostgreSQL persistence
- Ollama only if you choose the optional local model provider

### Install and test

~~~bash
git clone https://github.com/Orient-os/Orient.git
cd Orient
npm ci
npm test
npm run check:syntax
~~~

### First local run

The first owner setup requires a unique bootstrap password of at least 15 characters. Keep it private and do not commit it. First startup rejects the old 10-digit bootstrap password. Update deployment scripts to generate a non-common secret of at least 15 characters. New owner and user passwords must be at least 15 characters and must pass the bundled common-password list. Spaces and pasted input are accepted, and the policy is applied on creation and change. Existing passwords remain valid for sign-in.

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

- Landing page: http://127.0.0.1:8080/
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
| ORIENT_OWNER_BOOTSTRAP_PASSWORD | First-run owner bootstrap secret | Required only when initializing a new owner identity; minimum 15 characters |

Additional runtime limits and persistence tuning options are defined in [src/core/config/index.js](src/core/config/index.js). Never commit secrets or real database credentials.

## CLI

The **orient** CLI is a thin authenticated client of the existing Runtime API; it is not a second task engine. The [agent action audit guide](docs/security/AGENT-ACTION-AUDIT.md) describes owner access, verification, export and retention.

~~~bash
npm run orient -- --help
npm run orient -- login
npm run orient -- tasks list
npm run orient -- task show TASK_ID
npm run orient -- task create "Prepare a plan for my next workday"
npm run orient -- logout
~~~

The CLI uses **ORIENT_URL** to select the server origin (default **http://127.0.0.1:8080**). It stores an expiring owner session and CSRF token in **~/.orient/cli-session.json** with restrictive file permissions. Treat this file as a credential. Remote origins require HTTPS; plain HTTP is accepted only for loopback development.

## Android companion

The Android project is a Kotlin/Jetpack Compose companion app (**android/**). The current app can:

- Authenticate to the ORIENT service on the **same Android device** through its loopback address.
- Require the owner to rotate the initial password before Runtime use.
- Submit a task to **/agent**, list tasks, and inspect task/execution information.
- Search the device's contacts locally after the user explicitly grants the optional **READ_CONTACTS** permission.
- Open the system dialer with a number for the user to review and place a call manually.

The Android client keeps session material in memory; it does not persist the owner session as a long-lived local credential. The app currently declares the Internet permission only. It does **not** automatically detect incoming calls, record calls, send messages, run a background agent, or provide a complete set of Android device adapters. A visible Android project is not proof of those planned integrations.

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

Run the local Node checks:

~~~bash
npm ci
npm test
npm run check:syntax
~~~

The repository's GitHub workflows currently include:

- **Strict CI:** Node 22/24 unit and architecture tests, static safety checks, PostgreSQL integration, full repository suite, and Android unit tests/debug APK.
- **Website Browser Acceptance:** Chromium checks for owner first-run/authentication flows and English/Arabic mobile website branding.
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
| src/interfaces/http/ | Runtime HTTP server, routes, dashboard, chat and workbench interfaces |
| bin/orient.js | Runtime CLI |
| website/ | Public landing page, account pages, assets and shared brand mark |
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

## Contributing

Read **AGENT.md** and [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Inspect the current implementation and tests first, keep changes focused, define failure cases, and report the exact checks actually run. Do not add secrets, personal data, runtime state, or generated audit bundles.

## License

ORIENT is licensed under the [MIT License](LICENSE). The license applies to the repository's original code and documentation; third-party components remain subject to their own licenses. The **private: true** package setting prevents accidental npm publication; it does not make this GitHub repository private.
