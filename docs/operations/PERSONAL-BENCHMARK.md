# Local personal Runtime measurements

Use a Linux checkout with the project dependencies installed. The probe uses the existing Node HTTP client and production application entry point. This keeps session binding, CSRF, task admission and file revision checks in the measurement. No separate load generator or paid service is required.

```bash
node scripts/personal-benchmark.cjs > quick.json
node scripts/personal-benchmark.cjs --extended > baseline.json
node scripts/personal-benchmark.cjs --extended --compare < baseline.json > repeat.json
```

Keep the output with the tested commit ID outside the repository. The comparator reads at most 64 KiB of JSON from stdin and emits signed changes in the original units (new minus old). It checks engine, host platform and parallelism, Node and SQLite versions, account and Runtime counts, workload shape, errors and clean exit. Record the machine and other work running on it separately. Matching metadata alone cannot rule out host contention.

## Scope and safety

Each child uses a private temporary installation, loopback, random synthetic credentials, a fixed workload, a 12-second request timeout and a 60-second process limit. Runtime processes exit through SIGTERM. The parent accepts a result only after the child exits successfully. A failed assertion, timeout, incompatible baseline or child failure exits nonzero. The probe accepts no URL, real account, database or workload-size inputs.

The quick profile runs each engine in sequence. The extended profile runs two tenants at once per engine, with two authenticated users per tenant. The parent verifies overlapping measurement windows. Each tenant has its own Runtime and storage directory. This exercises concurrent installations on one host. Shared-database tenant isolation needs separate evidence.

| Scenario per Runtime | Attempts | Concurrent | Required result |
| --- | ---: | ---: | --- |
| List files | 120 | 4 | Each account sees exactly its file |
| Draft | 80 | 4 | Exact deterministic local response |
| Another account's file | 36 | 6 | 404 with no item |
| Task spike | 50 | 10 | Positive retry advice on each refusal, at most 24 admissions |
| Same revision writes | 16 | 16 | One winner per user, 14 conflicts and the two winning values persist |
| Extended list stress | 160 | 16 | Account view remains correct |
| Extended paced reads | 48 | 2 | 23 pauses of 500 ms span one full admission window |
| Extended task recovery | 2 | 2 | A read for each user succeeds after the window |
| Extended file capacity | 164 | 8 | Each user reaches 80 distinct files, six full responses overall, removing one file restores space |

The report uses nearest-rank latency percentiles. Throughput counts all measured attempts including expected refusals and includes pacing. Latency excludes pacing. CPU time combines client and server. RSS is sampled at request completion and may miss a brief peak. The two local stores have no connection pool, so the field is null. No performance threshold is set from this sample.

## Outstanding measurements for #513

- Measure PostgreSQL pool occupancy, waits, lock contention, migration and ledger startup. The migration work in #499 and #501 has merged.
- Exercise long soaks, network interruption, process termination and recovery under load. The short paced phase proves only window recovery. Approved workflow restart has a separate functional path in #517 and #526.
- Keep production async workers off while #185 and #189 remain open. This probe exercises synchronous requests only.

## Sample measurements on 26 December 2026

Two extended runs of the same code on base `02b8d60b` used Node 24.24.0, Linux x64, nine available CPUs and SQLite 3.54.1. Each run completed 2,704 measured attempts with zero unexpected errors. Each included 104 rate limits, 56 stale revisions and 24 full-workspace replies. These are expected outcomes in their respective scenarios. All eight child processes exited cleanly.

The table shows the 160-request list stress phase for each Runtime. The reported p95 is in milliseconds. Throughput is attempts per second.

| Engine and tenant index | First p95 | Repeat p95 | First throughput | Repeat throughput |
| --- | ---: | ---: | ---: | ---: |
| JSON 1 | 50.34 | 39.58 | 394.9 | 507.0 |
| JSON 2 | 54.33 | 32.49 | 406.2 | 555.7 |
| SQLite 1 | 34.21 | 57.19 | 569.8 | 379.7 |
| SQLite 2 | 31.68 | 58.58 | 598.8 | 380.5 |

The second SQLite run was slower on both installations. The JSON measurements moved in the other direction. Other tests shared the host during part of the first run. These same-code repeats show timing variation. They do not isolate a cause or establish a change in product performance. Compare repeated runs on an idle, fixed host before assigning a regression.
