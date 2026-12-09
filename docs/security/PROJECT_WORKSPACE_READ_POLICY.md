# Project Builder Workspace Read Policy

This document defines the bounded read contract used by Project Builder workspace operations.

## Read budgets

| Operation | Limit | Behavior |
|---|---:|---|
| Ordinary workspace text read | 1 MiB (1,048,576 bytes) default | A larger file is rejected before content is read. |
| Explicit per-read budget | Up to 256 MiB (268,435,456 bytes) | Callers may request a smaller explicit limit. |
| Maximum supported read ceiling | 256 MiB (268,435,456 bytes) | A requested `maxBytes` above this value is rejected before opening the file. |
| Modification before-image | 16 MiB (16,777,216 bytes) | The full before-image is retained for rollback, so this budget is intentionally smaller. |
| Streaming hash verification | Up to 256 MiB (268,435,456 bytes) | Hashes incrementally without materializing the complete file. |

## Stable failures

A read request above the supported ceiling fails with:

- Code: `WORKSPACE_READ_LIMIT_UNSUPPORTED`
- Meaning: the requested `maxBytes` is outside the supported workspace read contract.
- Timing: rejected before opening the target.

Oversized file content uses `WORKSPACE_FILE_TOO_LARGE`. Read-open failures are classified by the original operating-system error code:

- `ENOENT` → `WORKSPACE_READ_NOT_FOUND` (the target does not exist).
- `EACCES` → `WORKSPACE_READ_DENIED` (the operating system denied access).
- Other open failures → `WORKSPACE_READ_FAILED`.
- A symbolic-link open rejection retains `WORKSPACE_SYMLINK_DENIED`.

Each failure message is generic and must not contain an absolute filesystem path or raw operating-system error text.

Filesystem error messages exposed by discovery, audit, and workspace reads must not include raw operating-system messages or absolute filesystem paths. Use stable, path-free explanations; callers may separately report a validated workspace-relative path where the contract allows it.

## Hash representation

Workspace hashes use the SHA-256 digest of the UTF-8 text representation returned by workspace text reads. The streaming hash path decodes UTF-8 incrementally and hashes the resulting text representation, matching ordinary text reads even when the underlying file contains invalid UTF-8 byte sequences. Proposal generation, modification preconditions, before-image checks, rollback verification, and operation receipts must use this same representation.

## Discovery metadata

Project discovery uses `lstat` for every listed entry before classifying regular files or the `.git` entry. Directory-entry type hints are not authoritative. Symlinks are not classified as regular files.

A `.git` entry that is a symbolic link is accepted for discovery metadata only: `git.detected` is `true` and `git.type` is `symlink`. Discovery must not open the link, follow it, resolve its target, or inspect target contents. This rule is identical for valid and broken symbolic links; the target is never consulted.
