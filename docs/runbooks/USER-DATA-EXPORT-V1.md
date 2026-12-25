# ORIENT User Data Export v1

**Status:** Export v1 is implemented on main for native Linux with JSON or same-engine SQLite persistence; SQLite support merged in PR #529 (issue #426). This describes merged code, not a platform-wide release or full-device backup. Restore v1 is documented in `USER-DATA-RESTORE-V1.md`. This archive is not a full installation or database backup.

## Supported environment

- Linux only.
- JSON persistence (ORIENT_PERSISTENCE unset or json) or SQLite persistence (ORIENT_PERSISTENCE=sqlite). Same-engine only: JSON archives come from JSON data and SQLite archives come from the SQLite database. Cross-engine export/restore is not supported.
- Local filesystem roots only. <repoRoot>/data and ORIENT_DATA_DIR (or <repoRoot>/.orient-data) must be separate, non-overlapping directories on the same filesystem.
- The ORIENT Runtime, standalone website server, and every other ORIENT writer must be stopped. The shared process lock enforces this for ORIENT processes that use the supported entrypoints; it cannot stop an external program that ignores the lock.
- SQLite export reads the configured SQLite database file (default `config.agentDataDirectory/orient.db`) read-only and requires: a regular single-link file owned by the current user with private 0600 mode, no symbolic links in the path, no unresolved `-wal`, `-shm`, or `-journal` sidecars, schema version 2, and no active restore or memory-transaction journal. The database file is not modified or included in the archive.
- PostgreSQL is rejected before filesystem access. There is no fallback or partial database export.

## Commands

From a checkout:

    npm run orient-data -- inspect
    npm run orient-data -- export /safe/external/path/orient-user-data.orient
    npm run orient-data -- maintenance-lock inspect
    npm run orient-data -- maintenance-lock recover --confirm-recovery RECOVER-ORIENT-MAINTENANCE-LOCK --reason "verified that the previous ORIENT process is no longer running"

For local development, use npm link from the checkout to expose the orient-data executable in the user's PATH. The repository package is private and is not published to the public npm registry.

The destination parent directory must already exist. Export refuses to overwrite an existing file and refuses destinations inside either ORIENT data root. The archive is written to a private temporary file, synchronized, and published without clobbering an existing destination.

## What is exported

The allowlist is fixed and versioned:

| Source ID | Archive entry | Treatment |
| --- | --- | --- |
| memory.personal.v1 | memories.json | Raw JSON array; every record must explicitly contain the configured tenantId and scope: "personal". |
| memory.audit.personal.v1 | memory-audit.json | Raw JSON array; every event must explicitly contain the same tenant and personal scope. |
| owner.work-profile.v1 | owner-work-profile.json | Validated local owner work profile; absent file exports the documented empty default. |
| owner.chat-conversation.v1 | owner-chat-conversation.json | Validated owner chat history; absent file exports an empty history. |

Memory and audit are a required pair. Missing source files, invalid JSON, unknown ownership, missing ownership fields, or a tenant/scope mismatch reject the whole export. No records are silently filtered, normalized, defaulted, or partially exported.

For SQLite, `memories.json` and `memory-audit.json` are built only from the `memories` and `memory_audit` table rows after validating the explicit `tenant_id`, `scope`, and stored payload ownership for every row. Any row whose column or payload tenant/scope does not match the configured tenant and personal scope rejects the whole export; rows are never filtered. All other SQLite tables, including executions, events, idempotency, checkpoints, workflows, approvals, and the schema ledger, are excluded from the payloads.

Chat taskId values are retained as opaque historical references. They are not used to recreate or retry tasks. Runtime executions and events are not included. Export reads owner chat/profile only from the exact current ORIENT_DATA_DIR (or repository-root .orient-data default); it does not search CWD or discover/migrate files left behind by a previous data-root setting. Deployments that changed ORIENT_DATA_DIR must first identify the authoritative old root and configure it explicitly. Legacy-root migration remains unverified and is not silently attempted.

## Explicit exclusions

The archive does not include:

- .orient-data/owner.json, owner sessions, or owner.json.lockout-key;
- .orient-data/users.json or public account credentials;
- optional/legacy OwnerAuthService.stateFile session and login-attempt state;
- access audit, Runtime executions/events/idempotency/checkpoints/workflows/approvals;
- memory transaction journals, locks, temporary files, maintenance locks, recovery claims, or quarantine evidence;
- Project Doctor receipts, Project Builder workspaces, repository code, or orient.log;
- SQLite database file or sidecars; archives contain only the four logical personal-data payloads, not a database snapshot. Cross-engine archives are out of scope.
- Ordinary-user conversation aggregates under `data/agent/conversations-v1`, `data/agent/conversations-v2` and `data/agent/conversations-v3` (retired 2A1, internal 2A2 and inert 2C storage), including conversation JSON files, the separate SQLite conversation databases and sidecars. This archive cannot restore those histories. The owner chat payload above is a distinct owner-only history. Before activating real saved user conversations, the release must resolve the history-recovery limitation through a reviewed recovery and privacy contract; explicit owner acceptance of any separately reviewed export-only limitation is required. A warning alone is not activation approval.
- PostgreSQL data.

The target device's owner identity, password, sessions, and lockout key are not part of this personal-data archive. The owner identity bootstrap guide's full-identity recovery section is a separate future contract; it does not apply to this archive.

## Archive format and hard limits

The archive uses Node.js built-ins only and contains:

1. ASCII magic ORIENTUE1;
2. a 4-byte unsigned big-endian manifest length;
3. UTF-8 JSON manifest;
4. raw payloads in manifest order (no compression);
5. a 32-byte SHA-256 digest over all preceding bytes.

Each manifest entry has a stable sourceId, allowlisted name, schemaVersion, byte size, and SHA-256. The manifest records the app version, format version, tenant scope ID, personal scope, and creation time.

| Limit | Fixed v1 maximum |
| --- | ---: |
| Raw source file | 32 MiB |
| Payload entry | 32 MiB |
| Total payload | 256 MiB |
| Manifest | 1 MiB |
| Entries | 64 |

There are currently four allowlisted payload families, so the practical maximum payload total is lower than the defensive 256 MiB validator ceiling. Limits cannot be changed by environment variables or CLI flags.

The export CLI does not prompt for the application owner password; access is governed by the local OS account and filesystem permissions. The archive is **not encrypted**. It contains private memories and conversation history. Store it only in a protected location, apply appropriate filesystem permissions, and do not attach it to public issues, pull requests, logs, or support messages.

## Maintenance lock

All supported Linux Runtime and standalone website startup paths acquire data/agent/.orient-maintenance.lock before creating persistence adapters, recovering journals, or constructing repositories. Export takes the same exclusive lock in maintenance mode. A second process is rejected.

The lock records PID, process start identity from /proc, boot ID, PID namespace, host, owner kind, and a random nonce. A lock is released only if the file inode and nonce still match the process that created it.

- maintenance-lock inspect classifies the lock as absent, active, stale, or unverified.
- An active lock must not be removed.
- A stale lock is not deleted automatically. Recovery requires proof of a dead PID, a prior boot on the same host, or PID reuse in the same host/PID namespace; a host or PID-namespace mismatch is unverified and cannot be auto-recovered. Recovery also requires the literal confirmation token and a non-empty operator reason. The old lock is atomically moved into data/agent/.orient-maintenance-lock-quarantine/<nonce>/lock.json and retained as evidence.
- Corrupt, incomplete, or unverifiable locks fail closed. If a recovery claim itself is left behind after a crash, stop all ORIENT processes and preserve the claim/lock/quarantine evidence for manual operator review; do not delete it blindly.
- On non-Linux platforms, normal startup warns if a Linux lock is present and does not inspect, change, or remove it. Export and restore commands reject before filesystem access.

The lock protects cooperating ORIENT processes only; it is not an OS-wide lock against arbitrary external writers.

## Refusal conditions

Export refuses when the persistence engine/platform is unsupported (including PostgreSQL), the configured owner data path is relative, the two data roots overlap or cross filesystems, the lock is occupied/stale/unverified, a memory transaction journal or write artifact remains, a source is missing/unsafe/oversized, ownership is not explicit, the schema is invalid, a SQLite database file is missing/unsafe/has unresolved sidecars or an unexpected schema, or a destination already exists.

For SQLite, export also refuses if a restore journal or memory-transaction journal exists, so recovery must complete before exporting. Export never mutates the SQLite database to make it readable.

Export never runs application bootstrap, never imports app.js or server.js, never constructs repositories, and never performs memory migration or transaction recovery.

## Restore boundary

Restore is a separate command described in `USER-DATA-RESTORE-V1.md`. Do not manually unpack an archive over a live ORIENT data directory. Same-engine restore is supported for JSON and SQLite; cross-engine restore remains out of scope.
