# User data deletion

Apply, resume and abort are Linux-only. ORIENT provides no Windows or macOS deletion or recovery command for this operation. Run the command on the installation host as the Runtime operating-system user. Stop the Runtime, standalone website and workers first. Use the same persistence and owner-directory configuration as the Runtime. The integrated owner account must have completed its initial password change.

```sh
npm run --silent orient-data -- delete inspect --tenant example-tenant
npm run --silent orient-data -- delete apply --tenant example-tenant --confirm DELETE:example-tenant
npm run --silent orient-data -- delete apply --all --confirm DELETE:ALL
```

Use one scope per operation. Inspection is a schema inventory. Applying the operation requires the scope-specific confirmation and the current owner password entered in a hidden interactive prompt. The command checks ownership and prepares the full plan before modifying user data.

## Scope and verification

- **JSON** includes memory, memory audit, executions, events, checkpoints, approvals and idempotency. Ownership comes from the explicit tenant identity and the associated execution, where available. Conflicting or missing ownership blocks selective deletion.
- **SQLite** includes memories, memory audit, executions, events, idempotency, checkpoints, approvals, workflows and workflow leases. Explicit ownership and related execution or workflow records establish scope. A default `local` event column alone is insufficient for legacy events. The command verifies deletion inside a transaction. It then runs `VACUUM` after commit when rows were removed and truncates the SQLite write-ahead log.
- **PostgreSQL** includes executions, events, idempotency, checkpoints, approvals, workflows, resume and workflow leases, dispatch claims, worker registrations, tenant quotas, owner chat and work profiles. The command selects by the stored tenant column under exclusive locks on the ORIENT tables. All other clients of that database must disconnect. After commit, the command attempts `VACUUM ANALYZE` on affected tables when the maintenance role has permission. The report lists skipped tables and the reason. A failed `VACUUM` or `VACUUM ANALYZE` is reported as skipped maintenance after the verified deletion commits. A database administrator can run `VACUUM (ANALYZE) public.<table>` for each skipped table. PostgreSQL dead tuples need vacuuming or autovacuum to reclaim space and may persist while snapshots still need them. File-backed ORIENT memory, memory audit and operation receipts are also checked.
- **Personal assistant workspaces** include saved text files and daily lists under `personal-workspaces-v1`. Both JSON and SQLite use these per-account files. The owner-approved deletion journal covers them and their abandoned atomic writes. Tenant selection checks the tenant and user against the committed filename. External project directories and independent copies remain outside this operation.
- **Shared installation stores** include website accounts, access and activity logs and archives, local owner chat and work preferences, and provider settings. `--all` removes their user data. Tenant deletion covers tenant-owned records so the shared installation files are retained where tenant identity is unavailable. This includes website registrations whose records lack tenant provenance. The administrator’s identity, including their email and password verifier, remains available for recovery and maintenance.
- Both scopes revoke persisted owner sessions. Stopping the Runtime and website expires in-memory user sessions. The command records its start and completion in the metadata-only action ledger.

If database maintenance is skipped after deletion commits, the `data.deletion.completed` ledger entry includes `maintenanceSkipped: true`. The flag shares the completion record and contains no database diagnostics. On a maintenance error, stderr reports the driver code and a bounded message for the operator. The JSON result retains only the existing skip reasons and table names. Treat stderr as local diagnostic output.

The result contains the operation ID, selected scope, stores and removal counts. File-backed stores are verified against expected content hashes. Database stores are checked for remaining matching rows in the deletion transaction. Installation audit files and operation receipts are counted as files. Existing backups, replication archives, external systems and user-created workspace files are outside this operation. The report also lists files from earlier persistence modes such as `memories.json` after a switch to SQLite, the owner email, and the local CLI session file (`~/.orient/cli-session.json` or `ORIENT_CLI_SESSION_FILE`). The retained CLI file contains a revoked server session. SQLite free pages, PostgreSQL dead tuples, and copies of prior storage blocks are outside logical verification. This is logical deletion, not secure media erasure.

## Interrupted workspace writes

An interrupted save can leave a private staging file. A successful rename determines which revision is authoritative. On the first authenticated workspace request, the Runtime indexes staging names under the exclusive lock. Only the first request from the matching tenant and user checks and removes that account's recognized private staging files. Opening a different account leaves those files alone. A draft is never promoted over a saved file.

An unknown directory entry does not block ordinary workspace use. If any staging name or metadata for an account looks unsafe, the Runtime leaves that account's staged files in place. A verified committed workspace is still available. An unsafe committed file, an invalid directory or a lost lock still stops access. Owner deletion continues to reject unexpected entries before writing a journal. After successful password verification, the local command identifies the affected entry by its leaf name. Unexpected names are URL-encoded, or shown in hexadecimal for invalid UTF-8. Keep this diagnostic private.

When deletion runs first, it checks the same filename format and file constraints. It removes selected staging files before the committed copies, after the start audit. An interrupted first save with no committed copy can be attributed to a tenant only when the staged record proves its identity. If the first write was torn, tenant deletion stops before creating a journal. After normal stale-lock recovery, open the affected account's personal workspace once through the Runtime, stop it and retry the same tenant operation. Do not broaden the scope to work around this check. Unknown files and unsafe links require inspection.

## Interrupted operations

An unfinished deletion journal blocks Runtime startup, restore, JSON reassignment, memory-journal recovery and export. Read-only inspection remains available. Resume with the same engine, scope, confirmation and owner password by adding `--resume` to the original apply command. The journal contains the scope, counts and fingerprints. Each retry checks the current files against the original or resulting fingerprints and verifies ownership before any further changes. A source changed outside the operation causes the command to stop. A database transaction that rolled back can be applied again. A committed operation with no remaining scoped rows proceeds to verification.

If the process was killed, recover only its stale maintenance lock using the existing explicit `maintenance-lock recover` command, then resume the deletion. Keep the deletion journal in place. The action ledger may contain repeated lifecycle entries for an operation retried across a crash.

### Abandoning a pending deletion

If a pending plan can no longer be resumed, including `DATA_DELETE_PLAN_DIVERGED`, the owner who approved it can abandon it from the same owner data directory:

```sh
npm run --silent orient-data -- delete abort --confirm ABORT:DELETE
```

Stop ORIENT and enter the current owner password. If a crashed process left the maintenance lock, use its explicit stale-lock recovery command first. Abort removes the pending journal and allows normal startup. An authenticated owner can also abandon a malformed journal in the installation’s protected data directory. A future journal version is treated as corrupt, and the authenticated installation owner can abort and remove it. In either case the result marks the journal as corrupt and has no operation ID. It leaves current records in place and does not roll back any deletion or session revocation that already happened. The command reports whether it recorded the abort in the action ledger. Keep any remaining staging files for operator review before planning another deletion.
