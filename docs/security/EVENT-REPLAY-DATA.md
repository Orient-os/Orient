# Task text in events and recovery

| Event | Writer and consumer | Durable fields |
| --- | --- | --- |
| `goal.*` | The canonical execution pipeline writes goal lifecycle events. The execution checkpoint supplies the task input when the execution resumes. | Goal identity and structured lifecycle fields. Omit raw input and arbitrary goal metadata. |
| `memory.created` | The memory transaction coordinator emits memory lifecycle history. Retrieval goes to the authorized memory repository. | Memory identity, scope, category and creation time. Omit note text and arbitrary metadata. |
| `workflow.created` | The durable mission sink initializes the stream. The projection reconstructs workflows when the workflow snapshot is missing or stale. The recovered runtime workflow needs its original input to execute. | Keep the canonical input in this recovery record along with the workflow identity, definition and required creation fields. Protect the stream as task data. |
| `workflow.snapshot.replaced` | The durable mission sink emits reconciliation snapshots, including approval resolution. The projection applies the snapshot while replaying the same stream. | Reuse the input already reconstructed from the stream. Legacy replacement events with their own input still replay. Redact nested step error messages and retain allowlisted failure codes. |
| `workflow.step.failed` | The durable mission sink records worker failure. The projection and recovery service reconstruct and compare failed steps. | Step identity and an allowlisted diagnostic code with a fixed redaction marker. The projection applies the same redaction when replaying legacy step-failure events, so a repair snapshot never copies their raw error text. |
| `execution.failed` | The canonical execution pipeline records a failure. Diagnostic consumers can use the structured failure code. | An allowlisted diagnostic code. Omit exception messages. |

JSON, SQLite and PostgreSQL workflow repositories apply the same failure-code allowlist and fixed redaction marker to step errors and retry/compensation `lastError` values at snapshot `save` and `repair`, without mutating the in-memory workflow instance.

Removing canonical creation input would require a separately durable, access-controlled recovery record committed before the event refers to it. This design continues to reconstruct a workflow directly from its event history, including when no workflow snapshot survives. Existing events keep the values they were written with. The owner action ledger is a separate, metadata-only stream.
