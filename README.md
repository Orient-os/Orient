<p align="center">
  <img src="website/assets/orient-logo.svg" alt="ORIENT logo" width="152">
</p>

<h1 align="center">ORIENT</h1>

<p align="center">
  An open-source, local-first personal AI runtime for governed task execution.<br>
  One runtime. Explicit permissions. Observable results.
</p>

<p align="center">
  <a href="https://github.com/Orient-os/Orient/actions/workflows/strict-ci.yml"><img src="https://github.com/Orient-os/Orient/actions/workflows/strict-ci.yml/badge.svg?branch=main" alt="ORIENT Strict CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933" alt="Node.js 22 or newer">
  <img src="https://img.shields.io/badge/status-pre--release-orange" alt="Pre-release">
</p>

<p align="center">
  <a href="https://orient-os.github.io/Orient/">Project website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="docs/CAPABILITY_MATRIX.md">Evidence matrix</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

> **Project status:** Pre-release · Active engineering · Local-first.
>
> ORIENT is not a hosted SaaS, a production-ready enterprise service, or a finished cross-device personal assistant. The repository describes the implementation that exists today; passing tests prove only the scenarios they exercise.

## Overview

ORIENT is being built to turn a person's intent into controlled, observable work rather than merely generate a chat reply. Its goal is one personal assistant for everyday life, engineering, and business workflows, accessed through chat or voice on a phone or computer. The same Runtime must own the authority to plan, authorize, execute, persist, and recover work.

### Why ORIENT?

- **One canonical Runtime:** web, CLI and Android clients interact with the same task engine instead of implementing competing privileged execution paths.
- **Governance at execution time:** registered tools, plan validation, explicit capabilities, approval requirements and scoped identities constrain what an agent can do. A model's proposed action is not authorization.
- **Durable, inspectable work:** execution state, allowlisted events, approval records and action metadata support task inspection and covered recovery scenarios; a successful HTTP response is not itself proof of successful work.
- **Local-first by design:** the canonical Runtime HTTP service validates its loopback bind; deterministic planning does not require a paid model API. Optional models and external services have explicit configuration and authorization boundaries.

### See ORIENT

- [Public project website](https://orient-os.github.io/Orient/) · [Arabic website](https://orient-os.github.io/Orient/ar/) — static pages presenting recorded personal-assistant and owner task evidence; the homepage does not submit tasks, host a Runtime, or start one.
- [Watch the recorded personal assistant (WebM)](website-public/assets/personal-recording.webm) · [MP4 alternative](website-public/assets/personal-recording.mp4) — actual feature-gated local ordinary-user registration, private note search and durable dated checklist on [source revision `124ffb14eff30964345474c0d7b23563c23daa15`](https://github.com/Orient-os/Orient/commit/124ffb14eff30964345474c0d7b23563c23daa15).
- [Watch the historical recorded audit (WebM)](https://orient-os.github.io/Orient/assets/workbench-recording.webm) · [MP4 alternative](https://orient-os.github.io/Orient/assets/workbench-recording.mp4) · [Recording provenance](website-public/review/README.md) — the same continuous, 15.92-second local Workbench recording, captured on [source revision `dc9fe2046941da5e78a411ea47d0f4525acd69b7`](https://github.com/Orient-os/Orient/commit/dc9fe2046941da5e78a411ea47d0f4525acd69b7).
- [Capability and evidence matrix](docs/CAPABILITY_MATRIX.md) · [Product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md) — current boundaries and the intended product.

[![ORIENT local personal assistant, recorded exact note excerpt](website-public/assets/personal-assistant.webp)](https://orient-os.github.io/Orient/#recorded-personal)

The ordinary-user personal assistant is an experimental local feature. The recording registers a fictional account, saves a synthetic note, finds an exact quoted line and opens its source, then saves a dated checklist, marks one of three items complete, and verifies it after page reload. This is deterministic local formatting/search and persistence, not general model inference, a governed owner execution receipt, physical device sync, or cloud synchronization. Enable both `ORIENT_ANSWER_ONLY_ENABLED=1` and `ORIENT_PERSONAL_UI_ENABLED=1` on Linux with JSON or SQLite.

[![ORIENT local Workbench, recorded completed read-only audit](website-public/assets/workbench-audit.webp)](https://orient-os.github.io/Orient/#recorded-demo)

The actual authenticated local Workbench submitted a read-only project audit with model provider set to `none`. The task completed on 25 December 2026 at 22:30:55 UTC, found five audit observations, returned 37 execution events, and could be reopened after the page reloaded. Its single `project.audit` step neither modified files nor executed commands, tests, or builds. The recording is evidence of that local task, not live model inference, a hosted assistant, or execution on the public website. [Recorded execution evidence](https://orient-os.github.io/Orient/#recorded-evidence).

### What exists today

| Area | Current evidence and boundary |
|---|---|
| Runtime and task lifecycle | Canonical request path, plan validation, capability authorization, task status, approvals, events, and covered cancellation and restart/recovery scenarios where the selected adapter supports the required guarantees. [Architecture](docs/architecture/) |
| Workspace and memory | Registered, bounded repository-root read/list/search and governed project tools; local memory persistence and scoped tests. Not arbitrary device filesystem access or web search. [Capability matrix](docs/CAPABILITY_MATRIX.md) |
| Persistence and action evidence | JSON, SQLite and PostgreSQL adapters with capability-specific guarantees; action audit metadata, hash-chain verification with externally retained checkpoints and selected recovery tests. [Audit guide](docs/security/AGENT-ACTION-AUDIT.md) |
| Ordinary-user chat | Authenticated, caller-scoped task summaries on JSON/SQLite; separately gated Linux JSON/SQLite conversation storage and deterministic admission/own receipt lookup. The feature-gated local `/assistant` adds ordinary-user registration, private text files, exact line excerpts, dated checklists and deterministic formatting tools; task summaries remain read-only for ordinary users. Real answer-only model inference remains unavailable. [2C-01C-1 contract](docs/product/USER-CHAT-2C-01C.md) |
| Local data portability | Native Linux owner-data archive export/restore for JSON and same-engine SQLite, four allowlisted logical payloads only. Not ordinary-user conversation recovery, identity migration, full-device backup or Windows support. [Export guide](docs/runbooks/USER-DATA-EXPORT-V1.md) |
| Interfaces | Loopback web application, authenticated CLI, Kotlin/Compose Android companion. Native desktop packaging and physical-device acceptance remain open. [Android companion](#android-companion) |

Each statement is limited to the cited source and covered evidence. See the [detailed evidence matrix](docs/product/CAPABILITY-AND-EVIDENCE-MATRIX.md) before assessing a capability for production use.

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

The syntax script uses POSIX shell utilities; Windows users need a compatible shell for that check. Before running the full `npm test` suite, follow [Tests and CI](#tests-and-ci) to set up PostgreSQL, Playwright and Chromium, the local test server, and the Linux sandbox.

### First local run

The first owner setup requires a unique bootstrap password of at least 16 characters. Keep it private and do not commit it. First startup rejects the old 10-digit bootstrap password. Update deployment scripts to generate a non-common secret of at least 16 characters. New owner passwords must be at least 16 Unicode code points. New ordinary-user passwords must be at least 15 code points. The policy also limits input length. Both must pass the bundled common-password list. Spaces and pasted input are accepted, and the policy is applied on creation and change. Existing passwords remain valid for sign-in.

POSIX shell example (Linux; macOS/Termux behavior is not release-qualified):

~~~bash
read -rp 'Owner email: ' ORIENT_OWNER_EMAIL
read -rsp 'Unique bootstrap password (at least 16 characters): ' ORIENT_OWNER_BOOTSTRAP_PASSWORD
echo
export ORIENT_OWNER_EMAIL ORIENT_OWNER_BOOTSTRAP_PASSWORD
npm start
unset ORIENT_OWNER_BOOTSTRAP_PASSWORD
~~~

Windows PowerShell developer example (not proof of native Windows installer or sandbox readiness):

~~~powershell
$env:ORIENT_OWNER_EMAIL = Read-Host 'Owner email'
$bootstrap = Read-Host 'Unique bootstrap password (at least 16 characters)' -AsSecureString
$env:ORIENT_OWNER_BOOTSTRAP_PASSWORD = [System.Net.NetworkCredential]::new('', $bootstrap).Password
try { npm start } finally { Remove-Item Env:ORIENT_OWNER_BOOTSTRAP_PASSWORD -ErrorAction SilentlyContinue }
~~~

Open these addresses in the same browser:

- Local app landing page: http://127.0.0.1:8080/
- Ordinary-user personal assistant (Linux JSON/SQLite with both flags enabled): http://127.0.0.1:8080/assistant
- Owner sign-in: http://127.0.0.1:8080/auth?mode=owner
- Owner console: http://127.0.0.1:8080/owner
- Dashboard: http://127.0.0.1:8080/dashboard
- Task workbench: http://127.0.0.1:8080/workbench
- Owner chat: http://127.0.0.1:8080/chat
- Memory: http://127.0.0.1:8080/memory

Use the configured owner email in the owner sign-in form; when a new installation has no configured email, the default is owner@example.com. Complete the mandatory first-run password rotation before using owner Runtime operations. Changing the bootstrap environment variable does not rotate an existing account. The owner password is not generated or logged automatically.

To enable the experimental ordinary-user personal assistant on Linux, set both `ORIENT_ANSWER_ONLY_ENABLED=1` and `ORIENT_PERSONAL_UI_ENABLED=1` before starting the canonical app with `ORIENT_PERSISTENCE=json` (or `sqlite`) and open `/assistant`. It uses a separate local username/password (minimum 15 characters), not owner credentials. The assistant provides deterministic local note search and planning tools without activating a general model; owner-only task execution remains in the authenticated Workbench.

For isolated website-only testing, **npm run start:website-standalone** starts **server.js** without the canonical Runtime task routes. It is not the integrated application; use it only for local development and keep its separate ORIENT_HOST listener on loopback.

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
| ORIENT_MODEL_PROVIDER | Optional local model provider selection | none (no Ollama registration by default) |
| ORIENT_ANSWER_ONLY_ENABLED | Experimental ordinary-user answer-only storage/admission | 0; Linux JSON/SQLite only when enabled; does not activate model inference |
| ORIENT_PERSONAL_UI_ENABLED | Experimental local personal assistant UI | Off unless set to 1; requires `ORIENT_ANSWER_ONLY_ENABLED=1` on Linux JSON/SQLite |
| ORIENT_OLLAMA_BASE_URL | Local Ollama endpoint | http://127.0.0.1:11434 |
| ORIENT_OLLAMA_MODEL | Ollama model name | llama3.2:3b |
| ORIENT_OLLAMA_TIMEOUT_MS | Ollama request timeout | 60000 |
| ORIENT_OWNER_EMAIL | Canonical owner email for website sign-in | owner@example.com for new initialization if unset; existing stored email retained when unset |
| ORIENT_OWNER_BOOTSTRAP_PASSWORD | First-run owner bootstrap secret | Required only when initializing a new owner identity; minimum 16 characters |

Additional runtime limits and persistence tuning options are defined in [src/core/config/index.js](src/core/config/index.js). Never commit secrets or real database credentials.

## Architecture

The conceptual execution flow is:

```mermaid
flowchart TD
    I["Web / CLI / Android"] --> R["Canonical Runtime"]
    R --> P["Plan and validate"]
    P --> G["Authorization and approval"]
    G --> T["Registered tools"]
    T --> V["Observe and evaluate"]
    V --> S["Persist state and evidence"]
    S --> O["Status / response"]
    V --> C["Bounded recovery or re-plan"]
    C --> P
```

This is a conceptual map, not a guarantee that every capability implements every recovery path. Model output is untrusted input. Clients do not grant permissions by hiding or showing UI controls; the Runtime and persistence boundaries remain authoritative. Review the [architecture documentation](docs/architecture/), [product contract](docs/product/ORIENT-PRODUCT-CONTRACT.md), and [threat model](docs/security/THREAT-MODEL.md) for exact contracts.

## Web application

The public landing page is published at [https://orient-os.github.io/Orient/](https://orient-os.github.io/Orient/) through GitHub Pages. Its homepage shows a recorded ordinary-user deterministic personal assistant workflow and a separate historical read-only owner audit. Both recordings are served in VP9/WebM (preferred) and H.264/MP4 (fallback). There is no simulated task input or approval flow, and no hosted Runtime. The separate Connect page provides the existing explicit local pairing flow subject to its exact-origin and browser requirements.

The Runtime-backed web application is a separate local service. Start it on the user's device with the Quick start instructions above; its default listener is **127.0.0.1:8080**.

Phase A browser pairing requires a project-owned HTTPS domain and an already-running local Runtime configured with that exact origin. The shared `github.io` and `is-a.dev` domains are rejected by the Runtime. Phase A covers pairing, connection status, and session revocation, not browser-to-Runtime task dispatch. Use the local app for chat, tasks, approvals, and memory. See the [browser pairing guide](https://github.com/Orient-os/Orient/blob/main/docs/architecture/BROWSER-RUNTIME-PAIRING-PHASE-A.md) for setup and browser requirements.

| Path | Purpose | Access boundary |
|---|---|---|
| / | Local app landing page served from `website/index.html` | Public entry point on the local service |
| /auth | Sign-in and account registration | Public entry point on the local service |
| /assistant | Experimental personal assistant, own text files, exact local search, dated checklists | Ordinary local account; both personal/answer-only flags enabled on Linux JSON/SQLite |
| /account | Account and required first-run password-change flow | Authenticated account flow |
| /owner | Owner console, owner metrics, action audit, provider settings and approvals | Owner session and first-run password rotation |
| /chat | Owner chat interface backed by the Runtime | Owner session and first-run password rotation |
| /workbench | Task workbench backed by the versioned Runtime task API | Owner session and first-run password rotation |
| /dashboard | Execution dashboard: execution history, events, approvals, cancellation and resume | Owner session and first-run password rotation; separate from owner metrics |
| /memory | Local memory interface | Owner session and first-run password rotation |

The published landing page is built from [website-public/](website-public/) by [website-public/build.cjs](website-public/build.cjs). The [Public Pages workflow](.github/workflows/public-pages.yml) builds, verifies, and deploys the static artifact.

### Owner metrics are not the execution dashboard

The owner metrics panel is part of **/owner**, not **/dashboard**. It reports aggregate account counts from the account registry, authentication success/failure counts from the authentication activity log, and server errors as a separate count. Each metric has its own stated time window. It does not read executions, tasks, memory, or user devices, and it does not expose account names, email addresses, or account-level details. See [PR #470](https://github.com/Orient-os/Orient/pull/470).

## Runtime and HTTP task interface

The current HTTP surface includes:

- **POST /agent** — submit an input to the canonical agent/runtime path.
- **POST /api/v1/tasks** — create a versioned task with an idempotency key.
- **GET /api/v1/tasks** and **GET /api/v1/tasks/:id** — read bounded task summaries/details; owner or caller-scoped regular user on supported JSON/SQLite paths.
- **GET /api/v1/tasks/:id/events** — read task events within the authenticated caller scope.
- **GET /executions** and **GET /executions/:id** — read execution summaries and status.
- **GET /executions/:id/events** — stream allowlisted persisted events using SSE.
- **GET /approvals/pending** and **GET /executions/:id/approvals** — inspect pending approvals.
- **POST /executions/:id/resume** — request a policy-checked resume/approval continuation.
- **POST /executions/:id/cancel** — request cooperative cancellation.

The owner console also provides owner-scoped chat, profile, audit, approval, execution resume, and cancellation operations. Owner chat supports bounded text attachments only (the composed message has a 4,000 UTF-16 unit limit); this is not image/PDF/audio/video understanding. Authentication and authorization are enforced at the server/runtime boundary; hiding a browser control is not an authorization mechanism.

### Ordinary-user chat foundations

The ordinary-user surface is separate from owner chat. The read-only `/user/chat` UI lists caller-scoped task summaries using `/user/chat/tasks` on JSON/SQLite with owner authentication enabled and a verified ordinary-user session tag; it does not submit arbitrary prompts or persist conversation text. The experimental turn API is not integrated into that UI. The experimental `/api/v1/user/chat/` surface is off by default and restricted to native Linux JSON/SQLite when enabled. It combines authenticated session initialization, durable user-owned turns and deterministic admission with own receipt lookup. It is not a general conversational model: readiness remains false, ordinary answer requests fail explicitly with `LOCAL_MODEL_NOT_READY`, and selected limitation/clarification replies are deterministic. No provider, tool, real model inference, or owner fallback is activated by that slice. See [2C-01A](docs/product/USER-CHAT-2C-01A.md), [2C-01B](docs/product/USER-CHAT-2C-01B.md) and [2C-01C-1](docs/product/USER-CHAT-2C-01C.md).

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

The optional local model selector defaults to **none**, so Ollama is not registered by default. ORIENT can use deterministic planning without requiring a paid model API. The owner Runtime registers a fixed external provider catalog independently; setting the local selector to none is not a global network-disable switch.

An optional local Ollama provider is available in the code. To enable the optional owner Runtime Ollama adapter, set the following (the endpoint, model and timeout values shown are defaults):

- **ORIENT_MODEL_PROVIDER=ollama**
- **ORIENT_OLLAMA_BASE_URL=http://127.0.0.1:11434**
- **ORIENT_OLLAMA_MODEL=llama3.2:3b**
- **ORIENT_OLLAMA_TIMEOUT_MS=60000**

The Ollama adapter requires a literal loopback IP base URL and rejects redirects; this is not proof of isolation or network-egress restrictions inside the Ollama daemon. Install and run Ollama separately if you choose to use it; it is not bundled with ORIENT. Model-proposed plans/actions pass plan validation and tool authorization; generated answer text is not execution evidence. Owner Runtime external-provider adapters are bound to a fixed HTTPS catalog. They require an owner-wide provider/endpoint-origin consent grant and an in-process credential; this is not per-request or per-user consent. Tests cover missing consent/credentials, vault clearance during graceful shutdown and redaction using synthetic fixtures; this is not secure RAM erasure or proof of live external inference or per-user provider activation. See [PR #556](https://github.com/Orient-os/Orient/pull/556) and [provider idempotency inventory](docs/security/PROVIDER-AWARE-IDEMPOTENCY-INVENTORY.md). The separate ordinary-user answer-only path described above does not use these owner credentials. Native protected-path and sealed-executable verification exist as separately reviewed diagnostic source; they are not installed or wired to the application or Ollama, and do not activate local inference. See [local isolation qualification](docs/product/LOCAL-ISOLATION-01D2B.md).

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

For the append-only agent action ledger, use **orient-action-audit** to verify, export, or create/verify an external checkpoint. The ledger records action metadata and outcomes, not raw task or file contents. Its hash-chain verification is not a signed security audit; an externally retained checkpoint can detect changes to the confirmed prefix. High-risk starts require a synchronized audit record before execution; routine read-only/approval records are best effort, and a start without an outcome is an incomplete trail that needs investigation. See the [agent action audit guide](docs/security/AGENT-ACTION-AUDIT.md) and [PR #481](https://github.com/Orient-os/Orient/pull/481).

~~~bash
npm run --silent orient-action-audit -- verify
npm run --silent orient-action-audit -- export > /protected/archive/agent-actions.jsonl
npm run --silent orient-action-audit -- checkpoint > /protected/archive/agent-actions-checkpoint.json
npm run --silent orient-action-audit -- verify --checkpoint /protected/archive/agent-actions-checkpoint.json
~~~

The CLI uses **ORIENT_URL** to select the server origin (default **http://127.0.0.1:8080**). It stores an expiring owner session and CSRF token in **~/.orient/cli-session.json** with best-effort restrictive permissions; this is not a Windows ACL assurance. The path can be overridden by `ORIENT_CLI_SESSION_FILE`. Treat this file as a credential. Remote origins require HTTPS; plain HTTP is accepted only for loopback development.

## Android companion

The Android project is a Kotlin/Jetpack Compose companion app (**android/**), not a bundled Runtime. Start ORIENT separately on the same phone (the app currently guides users to Termux). The current app can:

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

- The canonical Runtime HTTP service (`npm start`) binds to loopback by default and validates its bind host. The separate website-only developer server does not provide the same canonical Runtime/authentication guarantees; keep it local. Neither is a public internet server.
- Do not expose it through a reverse proxy, tunnel, LAN bind, or public host without a separately reviewed HTTPS, authentication/session persistence, authorization, and operational boundary.
- Canonical authenticated owner mutation routes enforce origin and CSRF checks. Owner and public-user identities are separate. Do not infer equivalent guarantees from the standalone website fallback.
- Project inputs, files, tool arguments, and model output are untrusted. Runtime policy and authorization remain authoritative.
- The Linux CI sandbox proves only the tested CI environment and controls. macOS/Windows do not receive equivalent OS-level isolation from these tests; the optional unsandboxed compatibility mode must not be used for untrusted or multi-user workloads.
- Local file permissions do not protect against another process running as the same OS user or a compromised host.
- CodeQL, secret scanning, and automated tests do not constitute an external security audit or certification.

See [SECURITY.md](SECURITY.md) and [docs/security/THREAT-MODEL.md](docs/security/THREAT-MODEL.md) before using ORIENT with sensitive data.

## Local data export and restore

The `orient-data` CLI implements an owner-scoped personal-data archive for native Linux with JSON or same-engine SQLite. Stop all supported Runtime/website writers first, preserve a protected backup, review the runbooks and use the maintenance inspection before any change.

~~~bash
npm run orient-data -- inspect
npm run orient-data -- export /safe/external/path/orient-user-data.orient
npm run orient-data -- restore inspect --json
~~~

The archive covers four logical payloads: personal memory, personal memory audit, owner work profile and owner chat history. Restore requires a compatible empty target; it verifies archive content and has staged journal recovery and rollback for covered scenarios. It does not include account credentials, owner sessions, general-user conversation aggregates, executions, approvals, entire SQLite database files or PostgreSQL data. Unresolved SQLite sidecars fail closed; do not remove them manually. Read the [export guide](docs/runbooks/USER-DATA-EXPORT-V1.md) and [restore guide](docs/runbooks/USER-DATA-RESTORE-V1.md) for exact preconditions, confirmation and recovery procedures. The archive contains plaintext personal data with integrity checksums, not encryption or authentication; protect it with appropriate OS access controls and storage. Export uses local filesystem authorization; restore authenticates the target owner. Supported restore scenarios are same-engine; the archive format does not itself declare a storage engine. This is not a cross-device full backup or a Windows restore solution.

## Roadmap

The intended first-release journey is an easy-to-install local personal assistant: account registration, chat and voice, user-controlled media and files, clear permissions, durable outcomes, local lock and user-directed recovery on another device. Windows is the intended first native desktop installation target; supported platform isolation, actual inference, device acceptance, update/rollback and recovery remain release gates. One workspace identity boundary and member-scoped authorization must govern any future external connectivity.

Tracked design and verification work includes [workspace/tenant isolation #263](https://github.com/Orient-os/Orient/issues/263), [multimodal assistant #266](https://github.com/Orient-os/Orient/issues/266), [native install/update/rollback #429](https://github.com/Orient-os/Orient/issues/429), [user-data recovery #426](https://github.com/Orient-os/Orient/issues/426), and [governed tools #512](https://github.com/Orient-os/Orient/issues/512). These are open engineering goals, not a claim that the features have shipped.

## What is not yet delivered or proven

The following must not be inferred from the current codebase or a green CI run:

- A hosted public service, production-ready multi-user deployment, or production-scale capacity.
- A supported installer and release/upgrade/rollback lifecycle for non-developers.
- A complete phone/tablet/desktop synchronized personal assistant with background execution and full device adapters.
- End-to-end integrations for messaging, bookings, email, or other external personal workflows.
- A complete, supported user-facing backup/export and cross-device restore workflow, including ordinary-user histories and account recovery (the narrow Linux owner-data archive is separate).
- Comprehensive memory deletion, corruption recovery, and retrieval-quality guarantees.
- Multi-host worker orchestration or guarantees beyond the configured persistence adapter/profile and tested environment.
- Manual acceptance on every physical Android device, browser, or desktop platform.

The current implementation and test evidence should be evaluated capability by capability. The roadmap is not a statement that these items have shipped.

## Tests and CI

The full `npm test` suite runs unit, integration, and browser tests. Use a fresh, disposable checkout and test-only PostgreSQL/database credentials; never run it against a real personal-data checkout. The Runtime also stores repository-relative data under `data/agent`, so changing `ORIENT_DATA_DIR` alone is not sufficient isolation. The suite needs the environment configured by the **Full Repository Test Suite** job in [Strict CI](.github/workflows/strict-ci.yml). That job uses Node 24 on Ubuntu 24.04 with PostgreSQL 17.

1. Run `npm ci`, then install the pinned browser dependencies with `npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund playwright@1.55.0` and `npx playwright install --with-deps chromium`.
2. Start PostgreSQL and export `DATABASE_URL` pointing to a disposable test database. The integration tests write to it even when the Runtime test server uses JSON. The separate role-provisioning checks also require `ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION=1`; follow the dedicated CI job for those checks.
3. Set up Bubblewrap (`bwrap`), the AppArmor profile, and a working systemd user session with cgroup v2 CPU, memory, and PID controllers. Strict CI shows the package installation, profile configuration, and quota check used by the sandbox tests.
4. Start `node app.js` with `HOST=127.0.0.1`, `PORT=8080`, and `ORIENT_PERSISTENCE=json`. Export `ORIENT_DATA_DIR` pointing to a fresh temporary directory and `ORIENT_OWNER_BOOTSTRAP_PASSWORD` containing a newly generated test password of at least 16 characters. The browser test rotates that password, so use a fresh test server and data directory for each run.
5. Confirm that `http://127.0.0.1:8080/auth` responds successfully. From a shell with the same test environment, including the bootstrap password and data directory, run `ORIENT_BASE_URL=http://127.0.0.1:8080 npm test`. Stop the test server and remove its temporary data directory afterward.

The repository's GitHub workflows currently include:

- **Strict CI:** Node 22/24 unit and architecture tests, static safety checks, PostgreSQL integration, full repository suite, personal assistant opt-in Chromium tests, and Android unit tests/debug APK.
- **Website Browser Acceptance:** runs Playwright/Chromium checks for owner first-run/authentication flows and English/Arabic mobile website branding.
- **Public Pages:** builds the public site from `website-public/`, checks links, localization, and public-only output, and publishes the verified artifact from `main`.
- **CodeQL:** static code analysis.
- **Secret Scanning:** Gitleaks-based secret detection.
- **Security Evidence:** mutation and fuzzing checks for specified security targets.
- **SonarCloud PR diagnostics:** manually triggered pull-request diagnostic reporting.
- **Local isolation pin diagnostic:** manually triggered synthetic pinning/launcher checks, not production installation or inference.

### Reproducible evidence snapshot

For main commit [`9f9945dca692b99a7145e3603c3d4b00eb8c5949`](https://github.com/Orient-os/Orient/commit/9f9945dca692b99a7145e3603c3d4b00eb8c5949) (25 December 2026 UTC), [Strict CI](https://github.com/Orient-os/Orient/actions/runs/51864880927) succeeded: Node 22 and 24 unit/architecture suites each passed 2,101 tests; the full repository suite reported 2,415 tests, 2,413 passed, 0 failed and 2 skipped; PostgreSQL integration reported 9/9. [Browser Acceptance](https://github.com/Orient-os/Orient/actions/runs/51864880893) exercised 11 tests successfully; [Public Pages](https://github.com/Orient-os/Orient/actions/runs/51864880971) exercised 10 tests successfully and deployed the verified static site. [CodeQL](https://github.com/Orient-os/Orient/actions/runs/51864880899) and [Secret Scanning](https://github.com/Orient-os/Orient/actions/runs/51864880898) also completed successfully. Security Evidence did not run on this push; this is not an additional security-test result. The demo changes in this revision are limited to public-site sources, assets, tests, and documentation; the Runtime source itself is unchanged from the recording revision.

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

ORIENT has an owner-approved user-data deletion path with interruption recovery and explicit resume/abort handling. Apply, resume, and abort are **Linux-only**. The operation targets a verified tenant or installation-wide scope; it is not a selective ordinary-user deletion guarantee. Aborting stops pending deletion rather than undoing committed deletion. The operation performs **logical deletion**, not secure media erasure; backups, replication archives, external systems, user-created workspace files, and residual storage blocks are outside its verified scope. Review the [user data deletion guide](docs/security/USER-DATA-DELETION.md) and [PR #484](https://github.com/Orient-os/Orient/pull/484) before use. The guide's remaining reclamation and scope limitations still apply.

## Contact

Use [GitHub Issues](https://github.com/Orient-os/Orient/issues) for public project questions and bug reports. Follow [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Contributing

Read **AGENT.md** and [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Inspect the current implementation and tests first, keep changes focused, define failure cases, and report the exact checks actually run. Do not add secrets, personal data, runtime state, or generated audit bundles.

## License

ORIENT's original code and documentation are licensed under the [MIT License](LICENSE). Third-party components retain their own license terms and notices, including the [IBM Plex Sans Arabic](website-public/assets/ibm-plex-arabic-OFL.txt) and [Instrument Sans](website-public/assets/instrument-sans-OFL.txt) font licenses and the [RFC 6234 BSD-licensed code notice](src/infrastructure/model/local-isolation/vendor/rfc6234-sha256.h). Dependencies have their own license and redistribution requirements; see [package-lock.json](package-lock.json) and [upstream reuse policy](docs/architecture/open-source-reference-audit.md). Any future binary distribution must preserve applicable notices and verify the actual packaged components' licenses. This is not a complete third-party license inventory or a trademark grant. The **private: true** package setting prevents accidental npm publication; it does not make this GitHub repository private.
