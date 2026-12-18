# Approval Decision and Resume Recovery

## State sequence

The approval lifecycle uses existing durable records; this change adds no public API and no new persisted state.

1. **Execution admission.** `RequestExecutionCoordinator.execute` creates the execution context and persists its execution/checkpoint state through `ExecutionPersistenceCoordinator`.
2. **Approval challenge.** `AgentLoop.run` raises `APPROVAL_REQUIRED`. `RequestExecutionCoordinator.execute` stores the pending step in checkpoint metadata, issues the challenge through `ApprovalService.issue`, records `approval.challenge.persisted` with the exact `approvalId` and `executionId`, and persists the checkpoint. For task-backed work, `AsyncWorkflowWorker.tick` also leaves the step `PENDING`, transitions the workflow to `WAITING`, and persists `approvalBlocked=true`, `approvalExecutionId`, and `approvalId` through `WorkflowExecutionCoordinator`.
3. **Owner decision.** The owner dashboard handler in `src/interfaces/http/owner-dashboard.js` first sends `POST /owner/approvals/:approvalId/decision`, then sends `POST /owner/executions/:executionId/resume`. The decision route is routed by `src/interfaces/http/server.js` to `agentRoutes.decideApproval` in `src/interfaces/http/routes/agent.routes.js`. It calls `AgentService.decideApproval`, `OrientRuntime.decideApproval`, `ApprovalService.decide`, and `ApprovalService._decideUnlocked`. `ApprovalRepository.recordDecision` stores the immutable decision and actor metadata. The durable decision becomes `decision.status=approved`; it is not itself an execution dispatch. The decision request is idempotent for the same owner and decision, so retrying the UI after a lost resume response does not create a second decision.
4. **Resume dispatch.** `POST /owner/executions/:executionId/resume` reaches `agentRoutes.resume`, `AgentService.resumeExecution`, and `OrientRuntime.resume`. `RequestExecutionCoordinator.resume` loads the checkpoint, obtains a durable resume lease, verifies the exact approval decision, persists `approval_resume_authorized`, and re-enters `AgentExecutionCoordinator` / `AgentLoop`.
5. **Tool authorization and side-effect boundary.** `AgentLoop.run` marks the step `running`, creates the tenant-scoped idempotency reservation, and persists the `step_started` checkpoint before consuming the approval. Only after those durable records exist can the tool boundary be crossed. A restarted loop recognizes a persisted running step only when the matching idempotency record exists; it reconciles that operation instead of blindly replaying it.
6. **Terminal reconciliation.** `RequestExecutionCoordinator.resume` persists the terminal execution and checkpoint. If a task workflow exists, `WorkflowExecutionCoordinator.reconcileApprovalResume` transitions it to `COMPLETED`, `FAILED`, or `CANCELLED`, sets `approvalDecisionStatus`, and clears `approvalBlocked`.

## Interruption windows and recovery

The first critical window is after the `approved` decision commits but before resume starts. The approval record says `approved`, while a task workflow may remain `WAITING` with `approvalBlocked=true`; a direct execution has a persisted challenge event in its latest checkpoint but no workflow snapshot. Both synchronous and asynchronous workflow schedulers exclude approval-blocked workflows from generic queue recovery.

During `OrientRuntime.start`, after infrastructure recovery and before Runtime becomes `READY`, the private approval recovery pass:

- Enumerates approval-blocked workflow snapshots for the Runtime tenant and approved execution records with a latest checkpoint containing `approval.challenge.persisted`.
- Uses the checkpoint's latest challenge event to identify the exact `approvalId` for direct executions. It matches the Runtime tenant and `userId`; if workflow and checkpoint challenge IDs disagree, recovery fails closed.
- Calls `ApprovalService.getDecisionForExecution`, which returns only the matching decision, expiry, and consumed flag without exposing the full approval scope. Pending, rejected, mismatched, or invalid decisions are not executed.
- For an unused approved decision, validates it through `ApprovalService.getApprovedForExecution` and passes that exact approval to the existing `RequestExecutionCoordinator.resume` path.
- For an already-consumed approved decision, does not pass the consumed approval as fresh authorization. Resume is allowed only when the checkpoint proves the step was already started and `AgentLoop` can verify the corresponding tenant-scoped idempotency record. The tool-specific reconciliation path determines whether the operation completed; missing or ambiguous idempotency evidence fails closed.
- Consumes a fresh approval only after the running-step checkpoint and idempotency reservation have been persisted. Therefore, a crash after consumption leaves durable evidence that the step crossed the guarded boundary; a crash before that checkpoint leaves the approval unconsumed and eligible for ordinary resume.
- Requires a terminal execution result. If a workflow exists, it also requires that workflow to be reconciled before startup completes. Failed or incomplete recovery fails Runtime startup retryably instead of silently leaving approved work pending.
- If an unused approval has expired, records durable cancellation. A task workflow is resolved as expired; a direct execution resumes the durable cancellation path and must reach `CANCELLED`. A stale approval ID cannot expire a newer workflow challenge.

If the process stops after the owner decision commits, the next Runtime startup discovers the approved challenge from either the workflow snapshot or execution checkpoint and resumes it. The startup scan includes terminal execution records (`completed`, `failed`, and `cancelled`) as recovery candidates. After confirming the matching durable approval decision is `approved`, it passes the persisted terminal execution to `WorkflowExecutionCoordinator.reconcileApprovalResume`; it does not invoke resume again or replay the completed operation. A missing execution record remains a distinct `APPROVAL_RESUME_EXECUTION_NOT_FOUND` recovery failure, while an existing terminal execution is reconciled to the corresponding workflow terminal state. If reconciliation returns false while the workflow remains approval-blocked, recovery records `APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE`.

## Existing storage and state owners

- Approval records and decisions: `src/infrastructure/persistence/json/approval.repository.js`.
- Workflow snapshots: `src/infrastructure/persistence/json/workflow.repository.js`.
- Execution records: `src/infrastructure/persistence/json/execution.repository.js`.
- Execution checkpoints and resume leases: `src/infrastructure/persistence/json/checkpoint.repository.js`.
- Idempotency reservations and results: existing idempotency repository, consumed by `AgentLoop`.
- Recovery orchestration: `src/core/runtime/orient-runtime.js`; resume validation: `src/core/runtime/request-execution-coordinator.js`; tool boundary: `src/core/execution/agent-loop.js`; generic workflow recovery gates: `src/core/workflow/workflow-scheduler.js` and `src/core/workflow/async-workflow-scheduler.js`.

| Data | Existing owner | Durable content |
|---|---|---|
| Approval | `ApprovalService` / approval repository | `approvalId`, `executionId`, immutable `decision.status`, actor, timestamps, `used` |
| Execution | `RequestExecutionCoordinator` / execution repository | Execution status, tenant/user identity, cancellation metadata |
| Resume checkpoint | `ExecutionPersistenceCoordinator` / checkpoint repository | Restorable context, pending step, challenge event, plan revision, operation identity |
| Workflow | `WorkflowExecutionCoordinator` / workflow repository | Workflow state, pending step, `approvalBlocked`, approval/execution IDs, terminal resolution |
| Duplicate control | Existing checkpoint resume lease and idempotency repository | Lease ownership/fencing and operation reservation/result |

No persistence adapter, repository schema, migration, PostgreSQL implementation, or public route contract is changed by this recovery slice.


## Recovery failure state and owner resolution

Approval recovery is a one-time startup pass. A later call to `start()` on an already-ready Runtime does not rescan existing records. A candidate failure is isolated from other candidates and is persisted as `metadata.recovery.status = recovery_blocked`, with a stable reason code and timestamp, on the existing execution and/or workflow record.

A `recovery_blocked` execution is excluded from automatic recovery. The owner inbox exposes it as cancel-only; it must never be resumed automatically or treated as newly approved. If the metadata write itself fails, the runtime attempts a durable execution-cancellation request with the `approval_recovery_blocked:` reason prefix; that fallback is also excluded from recovery and surfaced in the owner inbox. The existing owner cancellation route records `cancel_requested` for a blocked execution and persists the cancellation request. A consumed approval is never supplied as a new authorization; only the existing idempotency and checkpoint reconciliation path may resolve an already-started operation.

The checkpoint user identity is required for recovery. Missing identity is rejected and the candidate is blocked; it is not inferred as the local owner.


## Workflow user-identity scope across persistence adapters

User-scoped workflow reads and recovery writes use one compatibility rule in JSON, SQLite, and PostgreSQL:

1. Use top-level `userId` when it is present.
2. For legacy records where top-level `userId` is absent, fall back to `metadata.userId`.
3. For a user-scoped write, every populated identity field on both the proposed snapshot and the existing snapshot must match the requested user. Missing or conflicting ownership is rejected; it is never inferred from tenant identity.
4. Approval-workflow lookup, workflow enumeration, and workflow save apply the same scope. PostgreSQL uses the same `COALESCE(payload.userId, payload.metadata.userId)` expression used by the JSON and SQLite fallback behavior.

A Runtime recovery candidate with missing or mismatched workflow, execution, or checkpoint identity is blocked at candidate construction. A foreign workflow is never mutated. When the execution belongs to the current Runtime user, its durable recovery metadata records the identity failure and the owner inbox exposes the reason.

Recovery enumeration includes records owned by the current user and records with no user identity, but never records explicitly owned by another user. Unowned records are included only so recovery can fail closed and report an identity failure; they are not treated as owned. Execution records linked to a workflow that is not visible in the current user scope are blocked rather than resumed as standalone executions.

Approval-workflow lookup by execution ID may return a redacted identity-failure marker when the matching workflow belongs to another user or has no verified user identity. The marker contains only the stable failure code; it does not return the foreign workflow payload. This lets recovery fail closed without exposing or mutating another user's workflow.

When the execution metadata write fails and cancellation fallback succeeds, the original recovery reason remains in `cancellationReason` and the secondary write error is stored separately in `metadata.approvalRecoveryWriteFailureCode`. The owner inbox exposes both fields. JSON, SQLite, and PostgreSQL execution adapters enforce the same user scope for this fallback.
