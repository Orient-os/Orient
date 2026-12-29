# Reading an owner review after evidence verification

This contract applies to the optional SQLite review integration. The default runtime
does not register an evidence resolver. A review-bound check requires a live session
checker at construction. Missing configuration raises
`PROJECT_REVIEW_SESSION_CHECK_REQUIRED` before any storage access.

The original attempt stays in `needs_review`. A verified result and its original
`checkedAt` timestamp are separate historical fields. Reading the task never runs
the tool, rechecks workspace files, creates a table or releases the reservation.

## Missing and invalid records

- With no matching resolution row, a valid review remains readable without a verdict.
- If a stored resolution cannot be validated, the owner task detail and review GET
  return HTTP 503 with `PROJECT_EXECUTION_STATUS_UNCONFIRMED` and `retryable: false`.
  The response deliberately omits the entire task and verdict. Showing an unresolved
  task here could hide a previously verified effect and prompt a duplicate request.
- A missing table during a recording attempt returns HTTP 503 with
  `PROJECT_REVIEW_STORE_NOT_PROVISIONED`. Reading a task does not provision storage.

On a validation failure, stop automatic retries. Preserve the database, its sidecars,
the reservation and evidence for authorized investigation. Do not delete the row,
reset the reservation, rerun the operation or infer that no effect occurred.
Follow the [SQLite rollback runbook](ORIENT-582-SQLite-Rollback-AR.md) before any
storage recovery. A historical verification does not authorize a new operation.
