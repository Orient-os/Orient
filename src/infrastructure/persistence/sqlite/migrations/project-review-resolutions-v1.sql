-- Explicit, offline provisioning for the isolated resolution store.
-- Manual provisioning only. The built-in schema_migrations runner does not load
-- this file. Without this table a resolution cannot be recorded (store_not_provisioned).
-- File evidence requires Linux. Windows cannot verify workspace after-images.
CREATE TABLE IF NOT EXISTS project_review_resolutions (
  attempt TEXT PRIMARY KEY NOT NULL CHECK(length(attempt)=64),
  proof TEXT NOT NULL CHECK(length(proof)=64),
  kind TEXT NOT NULL CHECK(kind IN ('verified','cancelled_before_effect')),
  checked_at TEXT NOT NULL CHECK(length(checked_at)=24)
) STRICT;
