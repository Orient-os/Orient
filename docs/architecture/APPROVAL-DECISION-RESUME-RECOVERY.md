# Approval decision and resume recovery

This document describes the durable approval and recovery paths in the integrated Runtime. A recorded approval is permission for a particular action, not unrestricted authorization, proof that the action ran, or a guarantee that an external operation can be replayed. The paths require the corresponding enabled persistence capabilities and verified adapter contracts.

## From challenge to execution

1. **Challenge.** When the tool boundary requires approval, [RequestExecutionCoordinator](../../src/core/runtime/request-execution-coordinator.js) persists the approval-required checkpoint, issues the challenge with the execution, step, tool, capability, plan revision, plan digest and operation identity, then records `approval.challenge.persisted` with the issued approval ID. A workflow waiting for its approval remains blocked rather than being dispatched by the generic workflow scheduler.
2. **Decision.** The authenticated owner dashboard records the decision before requesting resume. If the decision request conflicts, the dashboard rereads the recorded decision and continues only if it is approved. See [owner-dashboard.js](../../src/interfaces/http/owner-dashboard.js) and [ApprovalService](../../src/core/agent/approval/approval-service.js). A pending, rejected, expired or mismatched decision does not authorize an unstarted step.
3. **Explicit resume.** The owner operation passes the owner session and persistence principal through `OrientRuntime.resume` to `RequestExecutionCoordinator.resume`. The coordinator checks the durable checkpoint, tenant and owner, handles cancellation and authoritative terminal execution state, and uses the durable resume lease. It validates the matching approved decision (or recognizes a checkpointed started operation requiring reconciliation). It persists `approval.resume.authorized` before entering the agent loop. Mere sign-in is not a resume operation.
4. **Atomic step entry.** [AgentLoop](../../src/core/execution/agent-loop.js) creates the tenant-scoped idempotency reservation and records the running step. If a new step consumes approval, `onCheckpoint` must confirm `approvalConsumed: true` for `step_started`. [ExecutionPersistenceCoordinator](../../src/core/runtime/execution-persistence-coordinator.js) requires `commitApprovalStepStart` to commit consumption and the checkpoint together; absence or failure of the contract raises `APPROVAL_ATOMIC_CHECKPOINT_REQUIRED`. The registered tool is not allowed to start on an unconfirmed approval transition. An existing idempotency record is handled by the recorded-result or recovery path, not treated as a fresh start. If the operation already started but the required idempotency record is missing, or the outcome cannot be reconciled safely, the loop fails closed rather than blindly repeating the action.
5. **Reconciliation.** When an execution becomes terminal, [WorkflowExecutionCoordinator](../../src/core/runtime/workflow-execution-coordinator.js) reconciles the matching owned approval-blocked workflow to its terminal state and clears `approvalBlocked`. The durable terminal execution record is authoritative; recovery does not re-run a terminal tool operation just to update a checkpoint or workflow.

## What happens after a restart

[OrientRuntime.start](../../src/core/runtime/orient-runtime.js) runs the [approved-approval recovery pass](../../src/core/runtime/approved-approval-recovery.js) after infrastructure startup and before becoming ready. When the Runtime uses declared persistence capabilities, the pass requires both durable approvals and durable resume leases to be enabled. It uses an internal owner/tenant storage principal; that is not an authenticated HTTP session or a new owner approval.

| Durable state | Recovery behavior |
|---|---|
| Direct execution with a recorded approval decision but no matching durable resume authorization | Waits for an explicit resume. A fresh owner sign-in alone is insufficient. |
| Direct execution with a matching checkpoint challenge and durable resume authorization | May be considered for recovery if identity, decision and operation evidence agree. |
| Approval-blocked workflow with a matching approved decision | May be resumed at startup when its execution, checkpoint, workflow and approval identities match and the approval is usable. |
| Pending, rejected or unavailable current approval; nonterminal cancelled-requested execution | Not dispatched by the approval recovery scan. |
| Approval previously consumed | Recovery requires the matching started operation; the existing idempotency/reconciliation contract still applies. |
| Terminal execution with a matching approval-blocked workflow | Reconcile the workflow without re-executing the terminal action. |
| Ambiguous or inconsistent evidence, incomplete reconciliation, foreign checkpoint | Refuse unsafe recovery; when the recovery pass can identify an owned candidate, persist the applicable recovery block or cancellation fallback. Do not write the foreign record. |

The pass does not acquire ownership of a foreign record or invent a decision. Loss or unavailability of the existing resume lease defers the candidate instead of granting another lease. A recovery-blocked record carries a bounded reason code; a subsequent scoped explicit resume rejects that record with `APPROVAL_RECOVERY_BLOCKED`. If the recovery pass cannot persist a required block it fails startup rather than claiming successful recovery. Do not manually mark approvals used, change record identities, or erase journals to make a task resume.

## Evidence and limits

The following regression suites exercise the described boundaries:

- [Startup recovery](../../test/unit/core/runtime/orient-runtime.approved-approval-recovery.test.js): eligible workflow before READY, terminal reconciliation, direct execution requiring resume authorization, pending/rejected cases, consumed approval path, durable block and foreign checkpoint.
- [Owner HTTP restart](../../test/integration/http-owner-approval-resume-restart.test.js): real owner decision, fresh owner sign-in and explicit resume after restart, and a verified workspace write in supported isolation.
- [Atomic approval step start](../../test/unit/infrastructure/approval-step-start.test.js), [JSON recovery](../../test/integration/json-approval-step-start-recovery.integration.test.js), [PostgreSQL concurrency](../../test/integration/postgres-approval-step-start-concurrency.integration.test.js): paired approval consumption and step checkpoint.
- [Approval binding](../../test/unit/core/execution/agent-loop-approval-binding.test.js) and [decision lookup](../../test/unit/core/agent/approval-service.decision-lookup.test.js): binding and decision lookup contracts.

These are scoped implementation tests, not a guarantee of exactly-once effects for arbitrary external tools or a claim of support on every operating system, persistence configuration, or device. The tool-specific operation receipt and reconciliation contract, the persistence capability gate and the configured isolation policy remain mandatory. If outcome evidence is missing, preserve it and investigate rather than approving or replaying a write just to make the task complete.
