# User data deletion

Run this maintenance command on the installation host as the Runtime operating-system user. Stop the Runtime, standalone website and workers first. Use the same persistence and owner-directory configuration as the Runtime. The integrated owner account must have completed its initial password change.

```sh
npm run --silent orient-data -- delete inspect --tenant example-tenant
npm run --silent orient-data -- delete apply --tenant example-tenant --confirm DELETE:example-tenant
npm run --silent orient-data -- delete apply --all --confirm DELETE:ALL
```

Use one scope per operation. Inspection is a schema inventory. Applying the operation requires the scope-specific confirmation and the current owner password entered in a hidden interactive prompt. The command checks ownership and prepares the full plan before modifying user data.

## Scope and verification

- **JSON** includes memory, memory audit, executions, events, checkpoints, approvals and idempotency. Ownership comes from the explicit tenant identity and the associated execution, where available. Conflicting or missing ownership blocks selective deletion.
- **SQLite** includes memories, memory audit, executions, events, idempotency, checkpoints, approvals, workflows and workflow leases. Explicit ownership and related execution or workflow records establish scope. A default `local` event column alone is insufficient for legacy events. The command uses a transaction and truncates the SQLite write-ahead log after verifying the selected rows are gone.
- **PostgreSQL** includes executions, events, idempotency, checkpoints, approvals, workflows, resume and workflow leases, dispatch claims, worker registrations, tenant quotas, owner chat and work profiles. The command selects by the stored tenant column under exclusive locks on the ORIENT tables. All other clients of that database must disconnect. File-backed ORIENT memory, memory audit and operation receipts are also checked.
- **Shared installation stores** include website accounts, access and activity logs and archives, local owner chat and work preferences, and provider settings. `--all` removes their user data. Tenant deletion covers tenant-owned records so the shared installation files are retained where tenant identity is unavailable. This includes website registrations whose records lack tenant provenance. The administrator's identity and password verifier remain available for recovery and future maintenance.
- Both scopes revoke persisted owner sessions. Stopping the Runtime and website expires in-memory user sessions. The command records its start and completion in the metadata-only action ledger. Existing backups, copies from previous persistence modes, external systems, database replication and backup archives, and user-created workspace files are outside the deletion scope. Secure media erasure is also out of scope.

The result contains the operation ID, selected scope, stores and removal counts. File-backed stores are verified against expected content hashes. Database stores are checked for remaining matching rows in the deletion transaction. Installation audit files and operation receipts are counted as files. Existing backup files and the action ledger are preserved.

## Interrupted operations

An unfinished deletion journal blocks Runtime startup and other maintenance mutations. Resume with the same engine, scope, confirmation and owner password by adding `--resume` to the original apply command. The journal contains the scope, counts and fingerprints. Each retry checks the current files against the original or resulting fingerprints and verifies ownership before any further changes. A source changed outside the operation causes the command to stop. A database transaction that rolled back can be applied again. A committed operation with no remaining scoped rows proceeds to verification.

If the process was killed, recover only its stale maintenance lock using the existing explicit `maintenance-lock recover` command, then resume the deletion. Keep the deletion journal in place. The action ledger may contain repeated lifecycle entries for an operation retried across a crash.
