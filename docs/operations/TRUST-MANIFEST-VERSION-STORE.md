# PostgreSQL trust manifest versions

This optional store records the highest accepted version and digest of one signing authority's trust manifest. It implements the `read()` and `compareAndSet(expected, next)` contract used by `verifyAndAcceptTrustManifest`. The signed format and offline verification remain unchanged. Application startup and the standard migration command never install this schema or start an updater.

## Authority boundary

Give each independent trust authority a separate database. A tenant or an HTTP request must never select the updater pool. The schema owner installs [the schema](../../scripts/install-postgres-trust-store.sql) once on an empty PostgreSQL 17 database. Existing objects cause installation to fail. Keep the schema owner, the trusted updater and the application Runtime under separate identities.

Grant the updater only connection access to that database, usage on `orient_trust` and `SELECT, INSERT` on `orient_trust.manifest_versions`. Use a dedicated, unprivileged login with no schema ownership, role administration or membership in privileged roles. Verify effective grants including inherited and default privileges. Give the Runtime no access to the schema. Keep updater and administrator credentials outside Runtime configuration. Use a dedicated `pg.Pool` with normal durable autocommit, bounded connection and statement timeouts and no other borrowers. The process that owns the pool must close it on shutdown.

The updater is trusted to verify the signed manifest against separately pinned roots. PostgreSQL enforces order and linkage. A writer credential by itself permits appending an arbitrary higher digest. Protect that credential accordingly. A database owner can replace or restore the entire database. Detecting rollback of the database itself requires a separately protected external checkpoint.

## Acceptance

```js
const { PostgresTrustVersionStore } = require('./src/infrastructure/evidence/postgres-trust-version-store');
const { verifyAndAcceptTrustManifest } = require('./src/infrastructure/evidence/trusted-evidence-trust-manifest');

async function acceptUpdate(manifest, trustedRootKeys, updaterPool) {
  const versionStore = new PostgresTrustVersionStore(updaterPool);
  return verifyAndAcceptTrustManifest(manifest, { trustedRootKeys, versionStore });
}
```

Version zero represents the initial empty store. Every positive version names its predecessor by both version and digest. Each predecessor has at most one successor, so concurrent writes that target different versions also contend. The verifier permits a forward jump. A missing table or initial row is an error. Never recreate a lost history as a startup fallback.

On an uncertain write or `EVIDENCE_TRUST_MANIFEST_STATE_RACE`, load the state again and verify the original signed payload before use. The same version and digest can be acknowledged again without another append. Older versions and conflicting contents are rejected. This store retains only the chain of accepted version and digest pairs. Keep the signed documents separately for verification. Decision evidence, retention and tenant-scoped evidence lookup remain separate parts of #510.

## Integration evidence

Run the existing PostgreSQL role-provisioning suite on its disposable test cluster. It creates a temporary database and a separate synthetic updater login, then checks competing writers, an interrupted transaction, lost acknowledgement, pool recreation, direct database constraints and Runtime denial. Never use a production or shared cluster for this suite.

```sh
ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION=1 node --test --test-timeout=120000 test/integration/postgres-role-provisioning.integration.test.js
```
