# User data deletion inventory

`orient-data delete inspect --all` and `orient-data delete inspect --tenant <id>` report the stores in scope for the configured persistence mode. The command reads no records, opens no database connection, and makes no changes. The output describes repository schemas. It does not certify that those stores exist or that they contain only the selected tenant's data.

The inventory distinguishes database tenant columns, ownership asserted in records, ownership requiring a legacy or related record, installation-wide data, and recovery artifacts. It includes file-backed memory in PostgreSQL deployments and the owner files used by JSON and SQLite. Store copies left from a previous persistence mode, database backups and replication archives, external application data, and files the user created in a workspace are outside this inventory.

## Required deletion boundaries

- The owner must authenticate, review the scope, and confirm the specific operation. Session records in `owner.json` and sessions held by the Runtime and website need explicit handling.
- Tenant deletion must prove ownership before changing any data. SQLite does not have tenant columns on executions, checkpoints, approvals, events, idempotency, or workflow leases. Prove ownership from authoritative records or require an owner-approved reassignment. A missing identity must block deletion. Website accounts and access audit rows also lack a tenant identifier and cannot be assigned to a tenant just from the deployment default.
- The maintenance lock protects the local integrated Runtime. Standalone website processes and workers on other hosts need to stop or use a shared maintenance barrier. Recovery journals, transaction logs and temporary files may retain before-images and must be included in verification.
- A destructive operation must record its start in the action ledger before changing data. Its resumable journal must persist the confirmed scope and verified progress through the stores without copying deleted content. Runtime startup should block until all intended stores have been verified. The result should list stores and counts, with no record contents.
- Existing backup archives and the metadata-only action ledger survive user-data deletion. Installing the application again or restoring an existing archive is a separate operation. Secure media erasure is outside the deletion contract.

The inventory is the preflight portion of #428. There is no destructive command or promise of tenant erasure until these ownership and recovery boundaries are enforced.
