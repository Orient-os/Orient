# ORIENT Charter

## Vision
ORIENT is a personal AI operating system that helps an individual understand, plan, execute, and verify authorized work across their devices.
It serves people who need a coherent, privacy-aware assistant with explicit control over consequential actions.

## Governing rules

1. **No change without a defined scope.** Each pull request states the problem, affected scope, acceptance criteria, and out-of-scope items. Evidence: the PR description and its changed-file list.
2. **The author cannot approve their own change.** A reviewer other than the change author must review the exact proposed head; unresolved review comments must be addressed. Evidence: GitHub review approval and resolved review threads on that head SHA.
3. **Bug fixes require regression proof.** Add a test that reproduces the defect and demonstrate that it fails before the fix and passes after it. Evidence: recorded test output for the failing baseline and fixed commit, plus relevant CI results.
4. **Claims must match observed evidence.** Do not describe a capability, check, or task as working unless it was actually exercised. Evidence: commands, test reports, CI run, and commit SHA; otherwise label it unverified or not tested.
5. **Platform support must be tested on that platform.** Do not infer device or operating-system support from another platform's CI. Evidence: environment/version and actual platform test results; otherwise record "Not tested".
6. **Security boundaries fail closed.** Authorization, permissions, secrets, and approval changes include denial-path tests and preserve policy enforcement. Evidence: negative/unauthorized test results and the relevant policy review.
7. **Persistent-data changes must be recoverable.** A schema or persisted-format change documents compatibility and demonstrates the applicable backup, rollback, or recovery path. Evidence: migration/recovery tests and their results.
8. **Secrets and private runtime data stay out of source control.** Never commit credentials, tokens, private user data, or runtime state. Evidence: changed-file review and applicable secret/scanning checks; any finding must be resolved before merge.
9. **Release requires a complete acceptance record.** A release candidate records version, artifacts, tested platforms, known limitations, rollback/recovery procedure, and owner acceptance. Evidence: completed release checklist tied to the release commit.
10. **Consequential actions remain under human authority.** High-impact actions and external-provider use follow the applicable authorization and explicit-consent policy; execution is auditable. Evidence: policy/consent tests and an audit record for the authorized action.

## Roles and decision boundaries

- **حمص — implementation:** prepares scoped changes, code, tests, and PRs. Does not independently review or approve their own changes.
- **شوشو — independent review:** examines the proposed change and its evidence, reports findings, and records a review. Must not approve a change they authored.
- **شفيق — work log:** records decisions, evidence links, status, blockers, and pending owner decisions. Does not implement, review, or authorize changes by virtue of maintaining the log.
- **محمود — project owner:** sets priorities, resolves owner-level decisions, accepts release readiness, and authorizes merge/release. Ownership does not replace independent review or passing evidence.

A person or agent that authored a change cannot be its approving reviewer. A review is independent only when performed by an actor other than the author; role labels alone are not evidence of independence.

## Stage gates

A change may advance only when its scoped deliverables are complete, required independent review is recorded, relevant tests and platform evidence are available, and no unresolved critical risk remains. The owner then decides whether to accept the result and authorize the next stage, merge, or release. A missing requirement means the gate remains blocked and the status must say why.
