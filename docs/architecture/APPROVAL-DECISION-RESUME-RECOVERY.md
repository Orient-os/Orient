# Approval Decision and Resume Recovery

## State sequence

The approval lifecycle uses existing durable records; this change adds no public API and no new persisted state.

1. **Execution starts.** `RequestExecutionCoordinator.execute` runs the plan and writes execution/checkpoint state through `ExecutionPersistenceCoordinator`.
2. **Approval is required.** `ApprovalService.issue` stores an undecided approval. `AsyncWorkflowWorker.tick` catches `APPROVAL_REQUIRED`, leaves the step `PENDING`, sets workflow state to `WAITING`, and stores `approvalBlocked=true`, `approvalExecutionId`, and `approvalId` in workflow metadata.
3. **Owner decision.** `POST /owner/approvals/:approvalId/decision` is routed by `src/interfaces/http/server.js` to `agentRoutes.decideApproval` in `src/interfaces/http/routes/agent.routes.js`. It calls `AgentService.decideApproval`, `OrientRuntime.decideApproval`, `ApprovalService.decide`, and `ApprovalService._decideUnlocked`. `ApprovalRepository.recordDecision` stores the immutable decision and actor metadata.
4. **Resume.** `POST /owner/executions/:executionId/resume` reaches `agentRoutes.resume`, `AgentService.resumeExecution`, and `OrientRuntime.resume`. `RequestExecutionCoordinator.resume` loads the checkpoint, obtains a durable resume lease, verifies the exact approved decision with `ApprovalService.getApprovedForExecution`, persists the `approval_resume_authorized` checkpoint, and re-enters `AgentExecutionCoordinator` / `AgentLoop`.
5. **Workflow reconciliation.** `OrientRuntime.resume` calls `WorkflowExecutionCoordinator.reconcileApprovalResume`. A terminal execution changes the workflow to `COMPLETED`, `FAILED`, or `CANCELLED`, sets `approvalDecisionStatus`, and clears `approvalBlocked`.

## Interruption window

The critical window is after the `approved` decision commits but before resume starts. The approval record says `approved`, while the workflow remains `WAITING` with `approvalBlocked=true`. Both synchronous and asynchronous workflow schedulers deliberately exclude approval-blocked workflows from generic queue recovery.

During `OrientRuntime.start`, after infrastructure/workflow recovery and before Runtime becomes `READY`, the private approval recovery pass:
- Reads workflows for the Runtime tenant and only considers approval-blocked records owned by the Runtime's configured `userId`.
- Looks up the exact `approvalId` and `executionId` through `ApprovalService.getDecisionForExecution`, which preserves the immutable decision and consumed flag without exposing the full approval scope. Pending, rejected, mismatched, or invalid decisions are not executed. A consumed approved decision is passed through the same resume coordinator only so it can reconcile an already-started idempotent operation or terminal execution; absent that durable evidence, resume fails closed.
- Resumes approved work through the existing `RequestExecutionCoordinator.resume` path, preserving the durable resume lease, checkpoint validation, and idempotency behavior.
- Requires a terminal execution result and successful `WorkflowExecutionCoordinator.reconcileApprovalResume` before startup completes. Failed or incomplete recovery fails Runtime startup retryably instead of silently leaving the request pending.
- If the approved decision has expired, requests durable execution cancellation and resolves that exact workflow as expired. A stale approval ID cannot expire a newer challenge.

If the process stops after the approval decision commits, the next Runtime startup performs this recovery. If it stops after execution reaches a terminal state but before workflow reconciliation, resume returns the durable terminal state and the workflow is reconciled without replaying the completed operation.

## Existing storage and state owners

- Approval records: `src/infrastructure/persistence/json/approval.repository.js`.
- Workflow snapshots: `src/infrastructure/persistence/json/workflow.repository.js`.
- Execution checkpoints and resume leases: `src/infrastructure/persistence/json/checkpoint.repository.js`.
- Recovery orchestration: `src/core/runtime/orient-runtime.js`; generic workflow recovery gates: `src/core/workflow/workflow-scheduler.js` and `src/core/workflow/async-workflow-scheduler.js`.

| Data | Existing owner | Durable content |
|---|---|---|
| Approval | `ApprovalService` / approval repository | `approvalId`, `executionId`, immutable `decision.status`, actor, timestamps, `used` |
| Execution | `RequestExecutionCoordinator` / execution repository | Execution status and cancellation metadata |
| Resume checkpoint | `ExecutionPersistenceCoordinator` / checkpoint repository | Restorable context, pending step, plan revision, operation/idempotency context |
| Workflow | `WorkflowExecutionCoordinator` / workflow repository | Workflow state, pending step, `approvalBlocked`, approval/execution IDs, terminal resolution |
| Duplicate control | Existing checkpoint resume lease and idempotency repository | Lease ownership/fencing and operation reservation/result |

No persistence adapter, repository schema, migration, PostgreSQL implementation, or public route contract is changed by this recovery slice.
