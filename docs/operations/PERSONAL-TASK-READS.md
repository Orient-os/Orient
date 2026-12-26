# Personal task reads under contention

The limit applies to authenticated GET requests to `/user/chat/tasks`. A tenant and user share a budget across sessions. Each Runtime allows 12 starts per account and 120 overall in a rolling 10 seconds, at most 4 concurrent reads per account and 24 overall, and at most 64 live account buckets.

## Retry policy

When a shared limit refuses an account with no recent or in-flight reads, the first such account gets priority for one opening. The Runtime stores one tenant/user key and an expiry, never the request or its session. Other accounts can use spare capacity. Priority ends on admission or one second after the advertised retry time. Repeated denials cannot extend it. Expiry is checked on the next request. The server neither queues work nor retries automatically.

The only signal to the caller is HTTP 429 with `TASK_READ_LIMIT` and an integer `Retry-After` in seconds. Known window delays round up. In-flight completion times are unknown, so the gate uses a one-second recheck unless another limit requires a longer wait. Clients should wait for the indicated delay and let the user choose whether to refresh.

This gives one new reader a chance when capacity returns. It cannot guarantee a deadline while operations remain in flight, while all registry entries are continuously renewed or for all simultaneous arrivals. One opening may sit idle until the priority expires. Restarting the Runtime clears all in-memory limits and priority.

## Local evidence

Run `node --test test/unit/interfaces/http/personal-tasks.test.js`. The HTTP test holds four requests from each of six accounts, refuses a seventh, frees one slot and retries the active accounts before the seventh retries through another session. On base `02b8d60b`, an active account got HTTP 200 and consumed the opening. With priority, all six retries returned 429, downstream calls remained at 24 and the seventh account got HTTP 200 on call 25.

The clock-controlled tests cover a different tenant with the same user name, 1,000 competing accounts, an unused reservation, a full registry and a rolling window with exactly one opening at 10 seconds. With 119 later timestamps at 1.2 seconds the first unserved reader can retry at 10.2 seconds. Other readers can use the next openings at 11.2 seconds.
