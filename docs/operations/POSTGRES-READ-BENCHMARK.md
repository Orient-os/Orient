# PostgreSQL caller read measurements

The PostgreSQL 17 integration job already provisions separate migration and Runtime roles. Its test fixture gives the database administrator a fresh database and synthetic records. This makes it possible to exercise the real caller-scoped repository and the existing `pg` pool without enabling public task access or production workers.

## Reproduce

Use a **disposable PostgreSQL 17 cluster** with an empty `orient_test` database. The provisioning suite creates and changes cluster roles, changes test object ownership and creates temporary databases. Never point this suite at a shared or production cluster. Install the project dependencies with `npm ci --ignore-scripts`. Supply the disposable administrator connection through `DATABASE_URL` in the environment.

Run one profile per fresh cluster. The first command uses the normal CI workload. The second selects the longer local run.

```sh
ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION=1 node --test --test-reporter=tap --test-timeout=120000 test/integration/postgres-role-provisioning.integration.test.js > quick.tap
```

```sh
ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION=1 ORIENT_TEST_POSTGRES_SOAK=1 node --test --test-reporter=tap --test-timeout=480000 test/integration/postgres-role-provisioning.integration.test.js > soak.tap
```

Keep the TAP result with the commit ID. Require a successful run, no skips and a `PostgreSQL read benchmark` JSON diagnostic. Compare matching profiles on the same host, server version, Node version and pool configuration. Repeat before assigning a regression. Keep the administrator URL outside saved evidence.

## What the numbers mean

- `migrationMs` times the first migration call using the migrator login. `ledgerMs` times the current-schema check on a fresh Runtime pool, including connection establishment. Both are outside the timed read batches.
- Before timing, the fixture holds a table lock in a transaction. Both reads must hit the 200 ms lock timeout with SQLSTATE `55P03`. After rollback, all four tenant and user pairs must read the exact expected page and count.
- Each batch submits 16 caller-scoped pages through two connections. The quick profile runs eight batches. The soak runs 1,201 batches with 250 ms between batches, for at least five minutes. The next batch always waits for the previous one to finish.
- Page latency includes acquisition, transaction, query and validation. Pool acquisition measures from checkout request to client delivery. Percentiles use nearest rank. Peak queue depth is sampled after checkout dispatch. Throughput includes pauses, individual latency excludes them.
- CPU and sampled peak RSS cover the Node test process during the read batches. PostgreSQL server resources need separate monitoring. Fixture users share one database across two tenants. Each query checks ordered IDs and total, including the empty view. The test checks the execution and event payloads again after load, verifies clean principal settings on both sessions and requires zero pending or checked-out clients.
- Any unexpected error fails the test. Timing is descriptive. A five-minute paced run only covers short-term recovery and contention. It cannot establish day-long stability, sustained production capacity or external provider behavior.

## Local sample on 26 December 2026

Base `124ffb14`, Linux x64, Node 24.24.0, nine available CPUs, PostgreSQL 17.12 over loopback, schema 12, `pg` 8.23.1. Each row used a new test cluster. Durations and percentiles are in milliseconds.

| Profile | Pages | Migration | Ledger | Page p50 | Page p95 | Page p99 | Pool p95 | Pages/s | CPU ms | RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Quick 1 | 128 | 42.77 | 8.227 | 6.102 | 13.775 | 17.1 | 11.741 | 1308 | 105.972 | 70 |
| Quick 2 | 128 | 40.91 | 8.384 | 10.037 | 19.118 | 25.043 | 17.667 | 882 | 153.527 | 70 |
| Quick 3 | 128 | 47.15 | 14.497 | 8.624 | 17.314 | 22.187 | 14.595 | 1019 | 146.502 | 70 |
| Quick 4 | 128 | 37.76 | 7.76 | 7.263 | 13.921 | 20.759 | 12.32 | 1233 | 123.657 | 70 |
| Soak | 19216 | 39.31 | 11.262 | 10.176 | 29.463 | 50.772 | 25.045 | 59 | 14837.016 | 98 |

All five runs observed two active connections and 14 queued callers at peak, two expected lock timeouts, four successful recovery reads and zero unexpected errors. Both sessions returned cleanly with no outstanding requests. The soak took 326.54 seconds for the measured batches. The lower throughput includes 300 seconds of intentional pauses. Other local checks shared the host during part of that run. Compare the quick repeats with each other before interpreting a single latency change.

The production async worker and provider-idempotency cases remain separate under #185 and #189.
