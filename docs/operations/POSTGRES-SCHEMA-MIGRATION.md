# Explicit PostgreSQL schema migration

PostgreSQL 17 runtime startup requires a current migration ledger. Apply migrations
explicitly with the migrator login provisioned by `npm run db:roles`. Runtime
startup checks the ledger in a read-only transaction and never applies schema
changes. JSON and SQLite are unaffected.

1. Back up an existing database and rehearse on a disposable copy. Role
   provisioning can transfer existing ORIENT object ownership. Do not put the
   provisioning/admin URL in the Runtime or migration environment.
2. Use `npm run db:roles` with the administrative provisioning environment to
   set up the target database roles. Set `ORIENT_MIGRATION_DATABASE_URL` in a
   separate command environment to the provisioned `orient_migrator` login for
   that exact database. The command will not use `ORIENT_DATABASE_URL` or
   `DATABASE_URL` as a fallback.
3. Run `npm run db:migrate` and check the exit code before proceeding. The
   command uses the same advisory lock, schema and migration history as
   legacy startup, all in one transaction, and rolls back a failed migration.

The restricted migration login is verified before its transaction uses the owner
role. The temporary role and schema search path do not persist after the
transaction. Runtime startup reads with its configured runtime connection and
does not elevate to the owner role.

At the end of the same migration transaction, including an already-current
ledger, the verified migrator grants SELECT to `orient_runtime` on the explicit
`RUNTIME_READ_TABLES` allowlist in `postgres-runtime-read-grants.js`. It contains
the ledger, executions, events, idempotency, checkpoints, execution resume
leases, workflows, workflow leases, workflow dispatch claims, approvals,
worker nodes, tenant quota limits/reservations, owner chat messages and owner
work profiles. Missing, wrong-kind, or wrongly owned listed relations fail the
transaction with the relation name. No further provisioning run or manual
GRANT is required. No default SELECT privileges are added; unrelated tables and
views receive no grant. The migration adds no INSERT, UPDATE, DELETE, CREATE,
ownership or sequence privilege and does not remove previously existing grants.
A complete write/sequence grant inventory, runtime role enforcement, checks for
pre-existing excessive privileges, and write-path verification remain separate
prerequisites for production cutover.

## Read-only migration preflight

Run `npm run db:check` with the same restricted migration login to read the
migration ledger without applying migrations. The command opens a read-only
transaction and takes a shared advisory lock with a bounded wait so it cannot
inspect an in-progress migration. It fails distinctly for a missing, behind,
ahead, or inconsistent ledger. Never attempt to repair an ahead or invalid
ledger automatically.

A successful check proves that the saved migration versions match this ORIENT
build. It is not a physical schema, data integrity, or runtime-permission
audit. Runtime startup uses the same ledger comparison under its own read-only
transaction. Missing or pending migrations stop startup before listen with
instructions to run `npm run db:migrate` using the migrator role. Ahead or
invalid histories also stop without repairs. A missing runtime read permission
stops startup with instructions to check the runtime login and re-run the
explicit migration command. No database role cutover is performed.
