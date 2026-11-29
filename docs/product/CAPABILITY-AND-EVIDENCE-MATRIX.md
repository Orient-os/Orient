# ORIENT Capability and Evidence Matrix

This matrix deliberately separates repository evidence from product intent. "Present" means the capability is described in the current product contract or known project baseline; it does **not** by itself prove that every route, client, permission boundary, or end-to-end path passes acceptance tests. Do not change a row to Released without linking code and test evidence.

| Capability | Current classification | Evidence required before release | Next implementation action |
|---|---|---|---|
| Canonical Node.js runtime | Present; implementation exists | Runtime entry point, service wiring, integration tests | Map each task API handler to the canonical runtime and policy services |
| Capability authorization and risk policy | Present in core architecture; exact endpoint integration must be audited | Deny-by-default tests, unregistered capability tests, high-risk approval tests | Verify all client-originated execution paths cross the same gate |
| Durable task state and recovery | Partial / requires end-to-end proof | Restart/resume, idempotency, cancellation, timeout, event-sequence tests | Map existing persistence and recovery services to canonical task lifecycle |
| Android companion client | Partial | Build, emulator/device checks, session expiry/offline behavior, actual runtime integration; verify every device permission is optional and feature-scoped | Replace or wrap any feature-specific flows with shared task API; enforce docs/security/OPTIONAL-DEVICE-PERMISSIONS.md |
| Android optional permission handling / local contact lookup and safe dialer | Contact lookup requests READ_CONTACTS only when the user invokes lookup; denial preserves unrelated app use. CI passed; physical-device behavior unverified | `PhoneNumberTools.kt`, `PhoneToolsCard.kt`, `PhoneNumberToolsTest.kt`, merged PR #171 and Strict CI run #1684; still require real-device permission/dialer smoke test | Verify permission denial/grant, no-match and malformed numbers, and `ACTION_DIAL` handoff on a physical Android device; then record model/OS and evidence |
| Android task history/read | Partial: Android companion now calls authenticated `GET /api/v1/tasks` and exposes a validated `fetchTask(id)` client method; task creation still uses the legacy `/agent` route and cross-device transport is not implemented | Android client tests, server owner-session integration tests, tenant-isolation tests, and actual runtime integration | Move task creation to the unified API only after durable idempotency, scope resolution, and acceptance semantics are implemented |
| Responsive web client | Not verified as a complete shared-task client | Browser E2E at mobile, tablet, and desktop widths | Implement after server task contract and route mapping |
| Capability discovery API | Not verified | Contract tests prove only registered/enabled capabilities are returned | Expose registry metadata without duplicating runtime policy |
| Unified task reads and event trace | Partial: authenticated v1 task list/detail and cursor-paginated privacy-filtered event reads exist; event paging is bounded to the newest 200 stored events | Strict CI, owner-session denial tests, cursor pagination/gap tests, tenant-isolation tests; Android client method tests | Add durable event retention and end-to-end task/approval/event flows; keep creation/idempotency separate until its guarantees are implemented |
| Read-only workspace search/read | Not verified as a registered governed capability | Path traversal/symlink, output limits, scope, privacy and E2E tests | Add least-privilege read-only capabilities first |
| Governed file edits with diff/rollback | Planned; do not advertise as available | Path confinement, diff preview, backup, approval, atomicity, rollback and post-write verification | Design only after read-only capabilities are proven |
| Research-to-plan-to-verify orchestration | Partial/planned as a complete user workflow | Source provenance, bounded plan, preflight, real postcondition verification, recovery E2E | Connect existing planner/runtime/recovery services; never fake unavailable research |
| Validated procedural learning | Planned as a product-level acceptance gate | Provenance, repeatable tests, versioning, stale detection and rollback | Promote only test-proven procedures; failed attempts remain untrusted |
| Local user-data export and restore | Export v1 released; B2 restore implementation is in draft PR #436 and is not released | Export/restore contract, tenant and personal-scope checks, empty-target checks, owner identity preservation, hidden TTY password entry, v1/v2 journal compatibility, durable per-file progress and sequence validation, progress/hash reconciliation, single SIGKILL boundary sweep, final-HEAD Node 22/24 CI, security scans, and documented platform limits | Complete B2 evidence on final PR HEAD; review unresolved filesystem durability and target-device limitations before release |
| Cross-device synchronization | Not verified | Conflict tests, explicit sync state, authorization, offline queue and restore tests | Define persistence and conflict semantics before enabling sync |
| Physical Android device validation | Not verified by CI alone | Dated device/model/OS test record and reproducible acceptance steps | Keep physical-device evidence separate from build/emulator status |

## Evidence rules

- CI green is evidence only for the jobs and assertions that ran.
- Android compilation does not prove runtime permissions or physical-device behavior.
- A route returning HTTP success does not prove task completion; acceptance checks and postconditions must pass.
- A mock-only test does not prove integration with the canonical runtime.
- Documentation and roadmap items are not implementation.
- Unknown/unverified is not equivalent to failed, but must not be presented as released.

## Release gate template

For each capability, record: code paths; schema/version; authorization owner; data scope; supported platforms; unit/contract/integration tests; CI run URL and exact job results; emulator/browser viewport evidence; physical-device evidence where relevant; known limitations; rollback/recovery behavior; release decision and reviewer.
