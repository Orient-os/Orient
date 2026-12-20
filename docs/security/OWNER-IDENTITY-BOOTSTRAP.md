# ORIENT owner identity bootstrap

## Canonical identity

The website and Runtime share one canonical owner identity record at the configured owner-state path. The owner email is normalized with trim + lowercase and can be configured through the protected `ORIENT_OWNER_EMAIL` deployment setting.

The owner identity is separate from public customer-account records. Public registration cannot create or promote an owner. Owner capabilities are granted only after the canonical identity service validates the password and creates an owner session.

## First-run setup

Before the first production start, configure both values in the deployment platform's encrypted secret/environment settings:

- `ORIENT_OWNER_EMAIL`: the canonical owner email.
- `ORIENT_OWNER_BOOTSTRAP_PASSWORD`: at least 16 characters.

Do not put either value in source code, a checked-in `.env` file, GitHub issues or pull requests, build artifacts, Android packages, screenshots, logs, or support messages. The first-run password is never returned by an API and is persisted only as a salted scrypt verifier in the owner identity store.

First-run startup rejects a missing or common bootstrap password and any password shorter than 16 characters, including the legacy 10-digit value. Update older deployment scripts, CI jobs and secret configuration that generate or supply a 10-digit value. Generate at least 16 characters, for example with `node -p 'require("node:crypto").randomBytes(24).toString("base64url")'`, and supply the result as a protected secret. Once the owner state file exists, the bootstrap secret is no longer used to authenticate; changing the environment variable does not rotate an existing owner password.

The separate Runtime `OwnerAuthService` requires at least 16 characters when configured with `ORIENT_OWNER_PASSWORD`. The canonical account bootstrap setting `ORIENT_OWNER_BOOTSTRAP_PASSWORD` uses the same 16-character minimum; public accounts use a 15-character minimum.

## First sign-in and rotation

1. Open the ordinary ORIENT sign-in page.
2. Enter the canonical owner email and the bootstrap password.
3. ORIENT creates an owner session and marks it as requiring password rotation.
4. The shared account workspace presents the mandatory password-change form. Owner management APIs remain blocked while rotation is pending.
5. Choose a new password of at least 16 characters. The identity service revokes prior owner sessions and issues a fresh session with a fresh CSRF token.
6. The owner then uses the same sign-in form as every other account. The shared workspace adds owner-only controls based on the server-authenticated owner session.

## Recovery and rotation

For a forgotten or compromised permanent password, use the documented owner identity recovery procedure for the deployment environment. Do not overwrite or delete the owner-state file as a shortcut: it contains the canonical verifier and session lifecycle state, and replacing it without a controlled recovery procedure can lock out Runtime and website owner access.

A bootstrap secret supplied after the owner-state file has already been initialized does not reset the account. Recovery must be an explicit operator-controlled action with an audited backup and rollback plan. Rotate the permanent password from the authenticated owner workspace whenever possible, then revoke all other owner sessions.

## Lockout key and backup integrity

The owner state file is accompanied by a separate `owner.json.lockout-key` file in the same protected data directory. The sidecar contains a randomly generated 256-bit key used only to HMAC source-address identifiers in persisted login-failure records. It is not derived from the owner password verifier and is not stored in the owner JSON. Protect it with owner-only filesystem permissions. It is deliberately excluded from ORIENT User Data Export v1, which does not export owner credentials, sessions, or lockout key material. Any future full-identity recovery/backup procedure must define a separate encrypted, access-controlled contract for this key and its matching `owner.json`; this user-data archive is not that procedure.

Existing version-1 failure records created by older builds remain enforced during migration. If the sidecar is missing while version-2 lockout records exist, ORIENT fails startup closed; do not delete or regenerate the key as a recovery shortcut. Restore the matching sidecar only from a separately protected owner-identity recovery backup that also contains the matching owner state; ORIENT User Data Export v1 does not contain either file. Password rotation clears active lockout records but does not replace the sidecar key.

## Android boundary

The Android companion currently authenticates to the local ORIENT Runtime using the Runtime owner-session contract. That local Runtime authority is intentionally not silently converted into a public website/customer login. Any future cross-device public identity bridge must explicitly define token audience, device binding, revocation, offline behavior, and owner-vs-customer authorization before implementation.
