# Explicit PostgreSQL schema migration

This is an opt-in operations command for PostgreSQL 17 and the roles provisioned by
`npm run db:roles`. Existing runtime startup still applies migrations as it did
before. The command does not change runtime privileges or enable read-only
startup; JSON and SQLite are unaffected.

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

The restricted login is verified before the transaction uses the owner role.
The temporary role and schema search path do not persist after the transaction.
This phase does not change grants to the runtime login or select it as the
startup default. A later permissions and startup cutover needs its own review
and database smoke test.
