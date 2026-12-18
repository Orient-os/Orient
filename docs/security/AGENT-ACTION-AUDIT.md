# Agent action audit

The integrated ORIENT Runtime writes the action ledger to a private installation-specific directory under `~/.orient/action-audit`. Set `ORIENT_ACTION_AUDIT_DIRECTORY` to use a different private location outside the project workspace. The Runtime refuses paths inside the editable workspace. Workspace tool paths cannot follow links into the ledger. The owner console at `/owner` shows the latest verified events and offers a JSONL export. Reads and exports require an active owner session after password rotation. These requests also pass through the existing access audit.

## Events and failure behavior

The ledger records tool attempts, successful and failed outcomes, denials at the authorization boundary, approval requests and decisions, and expiry when observed during validation or a decision. An action ID connects a tool attempt to its result. An approval ID connects approval events. Records contain a sequence, time, event type, registered tool name, step number and generated IDs. They omit inputs, outputs, user or file text, paths, people, tenant identifiers, session IDs, credentials and error messages.

A mutation, external side effect, unknown effect, high or critical risk, or action that requires approval must have a synchronized start record before the registered tool handler runs. If storage is unavailable, the Runtime returns `ACTION_AUDIT_UNAVAILABLE` and stops the attempt without an automatic retry. If storage fails after the handler runs, the start record remains and the Runtime preserves the actual handler outcome to avoid repeating a completed side effect. A start without an outcome is an incomplete audit trail and must be investigated against the execution state. Routine read-only actions and approval lifecycle records are best effort. Audit write errors are logged with a fixed message and code.

## Text minimization and recovery

- Goal events omit the raw input and arbitrary metadata. Execution checkpoints retain the canonical task input for resumption.
- Memory-creation events omit note contents and arbitrary metadata. The memory repository retains the authorized memory record for later retrieval.
- Execution failure events omit free-form messages and carry an allowlisted diagnostic code. Workflow step failure events use an allowlisted code with a fixed redaction marker. Recovery compares step errors in that minimized form to support existing snapshots.
- Workflow definition, creation input and snapshot data remain in the workflow recovery stream because the projection needs them to reconstruct a mission. They are separate from the action ledger and must receive the corresponding data-store protections.

## Retention, export and deletion

The ledger is append-only through the Runtime, with no edit or delete route or tool. Keep it for the installation's lifetime by default. There is no automatic age-based deletion. The Runtime rotates at 16 MiB per segment, keeping the original sequence and previous hash across the boundary. Segments are retained for the installation’s lifetime. Keep them together with the active file. Verification checks all segments, and export includes them in sequence order. The active file and archives have a combined 128 MiB write limit. At the limit, new records and high-risk actions stop while the retained ledger remains verifiable and exportable.

**Warning:** Keep the active file, the numbered `.part-1`, `.part-2`, … archives, and the `.segments` index together. Verification ignores names outside the numbered formats and fails if an expected archive is missing, including the last one. Existing `.segment-<last-sequence>` archives retain their names. The first write registers legacy archives after verifying their chain through the active file. If an older ledger has archives only and lacks an index, restore the active file from trusted storage before writing.

Verify and export from the owner console or the host. The command requires access as the Runtime operating-system user.

```sh
npm run --silent orient-action-audit -- verify
npm run --silent orient-action-audit -- export > /protected/archive/agent-actions.jsonl
npm run --silent orient-action-audit -- checkpoint > /protected/archive/agent-actions-checkpoint.json
npm run --silent orient-action-audit -- verify --checkpoint /protected/archive/agent-actions-checkpoint.json
```

Run the command with the same owner data and audit directory environment variables as the Runtime, or pass the file path explicitly. Verification reports success with a record count or the first failing record number and reason. Export refuses a broken chain. Save checkpoints periodically to storage whose integrity is controlled independently of the Runtime. A checkpoint still verifies after later records have been appended. A stale writer lock after a crash requires operator review with all writers stopped. If rotation moved the old file before the process stopped, the next append continues from the last archived hash.

A user's data deletion leaves the installation ledger intact because it does not store that user's ID or contents. If deleting the entire installation, include the ledger and any separately retained exports in the operator's deletion scope. Export storage, access and expiry are controlled by the operator.

The unkeyed hash chain detects changed, reordered or missing interior records. The rotation index detects missing archives. A trusted checkpoint also detects lost active records or replacement through its saved record. If someone recomputes a different valid chain, verification reports the checkpoint where the mismatch is provable. It cannot locate the earliest rewritten record without a trusted copy. Records written after that checkpoint need a newer checkpoint for the same assurance. Store archives under access controls appropriate to operational metadata.
