# ORIENT User Data Restore v1

**Status:** User Data Restore v1 is implemented on main for native Linux with JSON or same-engine SQLite persistence; the SQLite restore and explicit orphan restore-journal temporary quarantine command merged in PR #529 (issue #426). Automatic startup deletion of orphan temporaries is still not performed; startup stays fail-closed until the explicit command is run.

## Supported environment

- Native Linux only. Android, Termux, proot, Windows, and macOS are unsupported. Restore checks environment markers, kernel metadata, `/proc` mount information, and known filesystem markers; unclear or inconsistent evidence is rejected before data access. This is detection, not a guarantee against a runtime that can spoof those signals.
- JSON persistence or SQLite persistence (ORIENT_PERSISTENCE=sqlite). Same-engine only: a JSON archive restores into JSON data, and a SQLite archive restores into the SQLite database. Cross-engine restore is out of scope and rejected. PostgreSQL restore is rejected before data-file access.
- Repository data and the configured owner data root must be separate, non-overlapping directories on the same filesystem.
- SQLite restore targets the configured database file (default `config.agentDataDirectory/orient.db`). That file must already exist as a regular single-link file owned by the current user with private 0600 mode, no symbolic links in the path, no unresolved `-wal`, `-shm`, or `-journal` sidecars, schema version 2, and empty `memories` and `memory_audit` tables. The database is never replaced wholesale; only those two tables and the two owner files are written.
- The Runtime, standalone website, workers, and every other ORIENT writer must be stopped before restore. The shared maintenance lock rejects cooperating ORIENT processes; it cannot stop an external process that ignores the lock.
- Restore operates on an existing installation's local data roots. It is not a full installation, database, credential, or device migration.

**Ordinary user conversations are excluded.** The separate legacy 2A1 and internal 2A2 conversation stores (JSON files or conversation SQLite database and sidecars) is outside the four destinations. Restore does not recreate those histories and leaves any existing target conversation records unchanged. Before activating real saved user conversations, the release must provide a reviewed full recovery backup for them or display an explicit restore warning that those conversations will not be recovered. See [the storage contract](../product/USER-CONVERSATION-STORAGE-V2.md).

## Required target-owner preparation

Restore never imports the source device's owner identity.

1. Install the same supported ORIENT release on the target device.
2. Configure `ORIENT_OWNER_BOOTSTRAP_PASSWORD` through the protected local secret mechanism described in [Owner Identity Bootstrap](../security/OWNER-IDENTITY-BOOTSTRAP.md).
3. Start ORIENT once so the target device creates its own local owner identity.
4. Sign in through the normal owner sign-in flow and complete the mandatory password change. Confirm the identity state has `mustChangePassword: false`.
5. Stop Runtime, standalone website, workers, and all other ORIENT processes.
6. Run the restore command below and enter the target device's current owner password at the hidden interactive prompt.
7. Start ORIENT normally after the command completes successfully.

The password entered is the target device's current owner password, not the source device's password. Restore verifies it locally and read-only. This offline verification does not run the web login rate limiter or login lockout policy; it does not create a session or change owner identity state.

## Commands

From the target checkout:

    npm run orient-data -- restore inspect --json
    npm run orient-data -- restore /safe/external/path/orient-user-data.orient
    npm run orient-data -- restore recover-orphan-temp --confirm-recovery RECOVER-ORIENT-RESTORE-ORPHAN --reason "verified that ORIENT was stopped after a crash and a protected data copy was preserved"

The inspection command is read-only. It reports the active restore and memory-transaction journal paths, their presence, whether both journals conflict, and any orphan `.restore-journal.*` temporaries (`orphanTemps`) in the agent data directory. If a restore journal is present, it also validates and reports its state and target metadata when possible. It does not recover, delete, rename, or repair journals or temporaries.

The orphan temporary command is described below. It operates on local file evidence in JSON, SQLite or PostgreSQL mode, takes the shared maintenance lock, requires the exact confirmation token and a non-empty reason, and quarantines one validated orphan temporary with a durable receipt. It never runs automatically at startup.

The restore command requires a real interactive TTY. Passwords are never accepted through command-line arguments, environment variables, or piped standard input, and the prompt does not echo the password. A non-TTY invocation is rejected before data-file access.

### Memory transaction journal recovery

This is a separate operation from User Data Restore. It recovers the JSON memory/audit transaction journal; it does not inspect or repair restore journals. A corrupt memory journal or invalid before-image cannot be repaired by this command and causes recovery to fail closed.

Before running it, stop the Runtime, standalone website, workers, and every other ORIENT writer. Preserve a protected offline copy of the complete data directory. The command also acquires the shared maintenance lock, which coordinates cooperating ORIENT processes but cannot stop an external writer that ignores the lock.

From the target checkout on native Linux with JSON persistence, run:

    npm run orient-data -- memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL --reason "Explain why recovery is required"

The exact confirmation token is required; a wrong token is rejected before data files are read or changed. The reason must be non-empty and no longer than 1024 characters. This command is JSON-persistence-only and accepts a memory transaction journal up to 256 MiB for explicit recovery. Normal startup continues to enforce the 1 MiB journal limit.

A valid prepared journal is rolled back from its verified before-images; a committed journal is finalized. Version-1 journals remain supported. Version-2 before-images are opened without following symlinks and verified for file type, ownership, link count, size, stable identity, and SHA-256 before any live memory or audit file is changed. If the journal or any before-image is invalid, recovery fails closed; do not delete, rename, or edit the journal or sidecars manually. Preserve the data directory and escalate for a separately reviewed recovery procedure.

If no journal exists, the command reports that no journal was recovered. The same orphan cleanup also runs automatically under the memory transaction lock during normal application memory reads, reconciliation reads, and writes whenever those paths check for an abandoned transaction; it is not limited to this command. The cleanup removes only recognized orphan .before.0 / .before.1 sidecars, their exact atomic-write temporary names (.before.N.txn.PID.UUID), and the exact journal atomic-write temporary name (.txn.PID.UUID). Every candidate is validated as a private, single-link regular file owned by the current user, and all candidates are checked before the first deletion. Unexpected names, symlinks, hard links, unsafe permissions, or changed identities are preserved and cause a fail-closed error that identifies the offending path. In particular, any unrecognized filename beginning with memory-transaction-journal.json.before. must be moved outside the data directory after ORIENT is stopped and a protected copy is preserved; do not delete or rename it while ORIENT is running. Unrecognized journal .txn. temporaries are likewise preserved and reported. Directory ownership and write-permission checks are performed only when matching orphan candidates exist, so an otherwise empty directory does not block ordinary memory access. This cleanup does not touch the live memory or audit files.

## Archive and ownership contract

Restore accepts only the version-1 `ORIENTUE1` archive produced by User Data Export v1. It validates the complete archive and all four allowlisted payloads before creating a restore journal or staging data:

| Payload | Required validation |
| --- | --- |
| `memories.json` | JSON array; every record has `tenantId === config.defaultTenantId` and `scope === "personal"` |
| `memory-audit.json` | JSON array; every event has the same configured tenant and personal scope |
| `owner-work-profile.json` | Supported version-1 owner profile schema |
| `owner-chat-conversation.json` | Supported version-1 chat schema; historical task IDs remain opaque and do not recreate tasks |

Unknown entries, duplicate entries, invalid schema, checksum mismatch, missing ownership, wrong tenant, or non-personal records reject the entire archive. Restore never filters, normalizes, or partially imports records.

## Empty-target contract

The target must be empty for all four destinations before staging:

- JSON: memory and audit must both be absent, or both exist as empty JSON arrays. One present without the other is rejected.
- SQLite: `memories` and `memory_audit` must both be empty (schema version 2 validated read-only before staging). Non-empty tables, missing/incompatible schema, unsafe database files, or unresolved sidecars reject before staging.
- Owner work profile and chat history must each be absent or exactly equal to their documented defaults.
- Inspection does not create default files.
- Before-images include both existing bytes and the absence of each target. For SQLite, the before-image of each memory table is the empty array snapshot. Any destination that is non-empty, customized, out of scope, or otherwise unknown rejects the entire restore before staging or live writes.

## Atomicity, recovery, and receipts

The restore process uses the shared maintenance lock and a durable restore journal. It validates the complete archive and destination state, stages every payload and every existing before-image, verifies staged bytes, durably records PREPARED, and only then enters APPLYING. Each target replacement uses an exclusive same-directory temporary file and an atomic rename.

Restore Journal v1 remains readable exactly as written: it has no per-file progress field, and recovery never infers progress for it. New restores write Journal v2, which retains the v1 fields and adds exactly four ordered progress records (`memory`, `audit`, `profile`, `chat`). Each record is `PENDING`, `STARTED`, or `APPLIED`; its `startedSequence` and `appliedSequence` identify the exact durable journal writes that recorded those transitions. Sequence values strictly increase, `appliedSequence` is greater than `startedSequence`, and the journal sequence is at least the last progress sequence. The progress records do not duplicate hashes: before existence/hash and after hash are derived from the corresponding target metadata. Final receipts use the same v1/v2 reader rules.

For each v2 target, restore first verifies that the live target still matches its before-image, durably records `STARTED`, writes and fsyncs an exclusive same-directory target temporary, renames it over the target, fsyncs the target directory, verifies the resulting payload hash, and durably records `APPLIED` before starting the next target. SQLite memory/audit targets are written with `DELETE` + ordered `INSERT` inside a single SQLite transaction per table and verified by serializing the table back to the exact payload; no target temporary files are created for those table targets, and the database connection is closed cleanly between steps. Other SQLite tables such as executions and events are left untouched. Recovery reconciles the durable progress state with the live before/after hashes. A third state or an impossible progress/hash combination blocks recovery without overwriting the target. During rollback, an already-restored before-image is skipped. When a target did not exist before restore, rollback removes it only when its current contents match the recorded payload hash; an absent target is already restored, and any other contents stop rollback. For SQLite, rollback restores both tables to their journaled empty-array before-images and removes the two owner files if they were absent.

If an apply is interrupted or fails, recovery restores and verifies every before-image. If the restore reaches COMMITTED, recovery finalizes the completion receipt and never rolls committed data back. Recovery is idempotent; an unknown or corrupt journal, unsafe temporary, conflicting journal, or unverified rollback blocks startup rather than guessing. Journal temporary files are removed only when a validated active restore journal authorizes the same `restoreId` and the exact next sequence; cleanup checks the temporary with `lstat` for a regular non-symlink file, one link, expected owner, and private mode. It does not read or validate the temporary contents, schema, or checksum. The file may be incomplete after a crash during its write; that is the expected artifact this authorization permits removing. If no such active record exists, a matching temporary is preserved and startup is blocked; filename shape alone never authorizes deletion.

### Orphan restore-journal temporary quarantine

A process death before the first active journal is published can leave a single orphan initial temporary in `data/agent` (for example `.restore-journal.<restoreId>.1.tmp`), while no active `restore-journal.json` exists. Startup deliberately stays fail-closed and **never deletes this automatically**; it reports `BACKUP_RESTORE_JOURNAL_TEMP_UNOWNED` (or `BACKUP_RESTORE_JOURNAL_TEMP_UNSAFE` for unrecognized names). The restore targets have not yet been staged or modified at this boundary. This applies to JSON, SQLite and PostgreSQL persistence. PostgreSQL does not support database restore or export; only the explicit local orphan quarantine is supported.

If `restore inspect --json` reports `orphanTemps` and you have confirmed ORIENT is stopped and preserved a protected offline copy of the complete `data/agent` directory and the four restore destinations, run from the target checkout on native Linux with its existing persistence configuration (do not switch engines):

    npm run orient-data -- restore recover-orphan-temp --confirm-recovery RECOVER-ORIENT-RESTORE-ORPHAN --reason "Explain why the orphan temporary is verified and safe to quarantine"

The command takes the shared maintenance lock and refuses if an active restore journal or memory-transaction journal exists, if a restore staging directory or target temporary for that restore id exists, or if there is zero, more than one, or any invalid/unexpected `.restore-journal.*` artifact. The single candidate must exactly match `.restore-journal.<uuid>.1.tmp`, be a regular single-link file owned by the current user with private 0600 mode, at most 1 MiB, and not a symbolic link. It is re-verified before renaming. It is moved into `data/agent/.restore-orphan-quarantine/` (private 0700 directory) under its original name, with directory fsyncs and a durable 0600 receipt at `data/agent/.restore-orphan-quarantine/receipt-<restoreId>.json` recording the original path, restore id, size, SHA-256, reason, and recovery time. Startup succeeds only after the orphan is no longer present at the original location. If the command reports missing, multiple, unsafe, active-journal, staging, or target-temporary errors, keep ORIENT stopped, preserve evidence, do not delete or move files manually, and escalate for a separately reviewed recovery procedure. No receipt or quarantine evidence is automatically deleted by v1. PostgreSQL quarantine does not connect to or change the database, run a restore, or modify live owner or repository data. All guards and the explicit confirmation remain mandatory.

**Recovery-scan scope (#608):** the active-journal cleanup functions `cleanupTargetTemps`, `cleanupJournalTemps` and `safeCleanupStage` in `data-restore-service.js`, and `cleanupOrphanAggregateTemps` in `json-persistence.js`, are not changed here. Their ENOENT handling is part of separate destructive cleanup and aggregate atomicity lifecycles; any change needs independent crash/rollback and identity-preservation regressions, rather than applying this read-only directory-scan rule indiscriminately.

The Runtime and standalone website inspect both recovery journals under the maintenance lock before creating persistence adapters, repositories, or listeners. If both `restore-journal.json` and `memory-transaction-journal.json` exist, startup fails closed without changing either journal. Use the read-only inspection command to see the paths and state. Do not manually delete journals or temporary files. The maintenance-lock recovery command repairs only the maintenance lock; it does not repair restore or memory journals.

SQLite interruption has two distinct recovery boundaries. If a table transaction committed and the SQLite connection closed before the restore journal recorded `APPLIED`, startup can verify the staged payload and roll back the incomplete restore using its before-images. If the interrupted process left an unresolved `-wal`, `-shm`, or rollback `-journal` file, startup refuses recovery and preserves the active restore journal. Do not delete, truncate, rename, or checkpoint these SQLite sidecars manually, and do not run the normal Runtime to clear them. Stop all writers, preserve the complete database, sidecars, staging directory and journals in a protected copy, and obtain a separately reviewed SQLite recovery procedure. Recovering a stale maintenance lock alone is not authorization to repair SQLite or discard any recovery evidence.

### SQLite pathname-binding follow-up (not a completed hardening guarantee)

The maintenance lock excludes cooperating ORIENT processes, not arbitrary external writers. Independent review of PR #529 identified these follow-up observations in `src/infrastructure/backup/sqlite-backup-store.js`:

- `withImmutableDatabase` opens a checked pathname with SQLite's immutable URI; a pathname metadata check does not bind the subsequent SQLite open to the inspected inode.
- `openRestoreDatabase` rechecks pathname type, single link, UID and private mode through `assertSecureSqliteFile` after SQLite opens, and compares device/inode to the pre-open pathname metadata. These are real checks but do not prove that SQLite's actual open refers to that inode throughout a substitution race.
- `assertNoSymlinkPath` rejects ancestor symlinks observed during its sequential traversal, and `assertSecureSqliteFile` rejects a symlink at the file itself. Concurrent ancestor replacement is not eliminated by these checks.

Treat these as bounded, separately reviewed follow-up hardening work; do not weaken the maintenance boundary or claim elimination of same-UID races. In particular, opening and closing an extra descriptor on a live SQLite file or SHM may release POSIX record locks held by the process (see [SQLite storage startup](SQLITE-STORAGE-STARTUP.md)); do not use that as a live verification workaround.

A final receipt is retained at:

    data/agent/.orient-restore/RESTORE_ID/final-journal.json

Receipts accumulate and are not automatically deleted by v1. They contain journal metadata and hashes, not imported payload bytes. A receipt-retention policy requires a separate reviewed change.

## Explicit exclusions

Restore does not import or modify:

- `.orient-data/owner.json`, owner password verifiers, sessions, login failures, or `owner.json.lockout-key`;
- public user accounts or credentials;
- source device identity, tokens, sessions, runtime executions, tasks, events, workflows, approvals, or checkpoints;
- SQLite database file or sidecar snapshots, PostgreSQL data, runtime configuration, repository code, or Android application data. SQLite restore writes only the allowlisted memory tables and owner files; it does not replace the database file or include other tables. Cross-engine restore is out of scope.
- backup archives, maintenance locks, lock recovery claims, or quarantine evidence.

The target owner's identity bytes are verified unchanged across restore. The archive is not encrypted and contains private personal data; protect it accordingly.

## Evidence and limitations

The implementation includes unit coverage for archive integrity, tenant/scope validation, destination empty-state, owner password verification, real owner bootstrap/login/password rotation, journal recovery, and a SIGKILL sweep across instrumented filesystem durability operations. CI evidence must be read from the final PR HEAD; a green run on an earlier commit is not evidence for a later change.

The SIGKILL sweep is not a physical power-loss test. Directory-fsync behavior, storage-controller caches, filesystem-specific crash semantics, and recovery after actual device power loss remain unproven on every supported target filesystem. No physical-device or Termux restore test is claimed. Conservative platform checks improve detection but cannot prove that a sufficiently capable runtime has not spoofed environment, kernel, procfs, or filesystem evidence. Cross-filesystem roots are rejected; a dedicated multi-device mount fixture has not yet been demonstrated in CI.
