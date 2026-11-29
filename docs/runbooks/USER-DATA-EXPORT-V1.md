# ORIENT User Data Export v1

**Status:** Export v1 is released. Restore v1 is being implemented separately in draft PR #436 and is not released until that PR is approved, fully validated, and merged. This archive is not a full installation backup.

## Supported environment

- Linux only.
- JSON persistence only (ORIENT_PERSISTENCE unset or json).
- Local filesystem roots only. <repoRoot>/data and ORIENT_DATA_DIR (or <repoRoot>/.orient-data) must be separate, non-overlapping directories on the same filesystem.
- The ORIENT Runtime, standalone website server, and every other ORIENT writer must be stopped. The shared process lock enforces this for ORIENT processes that use the supported entrypoints; it cannot stop an external program that ignores the lock.
- SQLite and PostgreSQL are rejected before filesystem access. There is no fallback or partial database export.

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

Chat taskId values are retained as opaque historical references. They are not used to recreate or retry tasks. Runtime executions and events are not included. Export reads owner chat/profile only from the exact current ORIENT_DATA_DIR (or repository-root .orient-data default); it does not search CWD or discover/migrate files left behind by a previous data-root setting. Deployments that changed ORIENT_DATA_DIR must first identify the authoritative old root and configure it explicitly. Legacy-root migration remains unverified and is not silently attempted.

## Explicit exclusions

The archive does not include:

- .orient-data/owner.json, owner sessions, or owner.json.lockout-key;
- .orient-data/users.json or public account credentials;
- optional/legacy OwnerAuthService.stateFile session and login-attempt state;
- access audit, Runtime executions/events/idempotency/checkpoints/workflows/approvals;
- memory transaction journals, locks, temporary files, maintenance locks, recovery claims, or quarantine evidence;
- Project Doctor receipts, Project Builder workspaces, repository code, or orient.log;
- SQLite databases/sidecars or PostgreSQL data.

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

Export refuses when the persistence engine/platform is unsupported, the configured owner data path is relative, the two data roots overlap or cross filesystems, the lock is occupied/stale/unverified, a memory transaction journal or write artifact remains, a source is missing/unsafe/oversized, ownership is not explicit, the schema is invalid, or a destination already exists.

Export never runs application bootstrap, never imports app.js or server.js, never constructs repositories, and never performs memory migration or transaction recovery.

## Restore boundary

There is no restore command in this release. Do not manually unpack an archive over a live ORIENT data directory. Staged, journaled, owner-authenticated restore is a separate B2 deliverable.
