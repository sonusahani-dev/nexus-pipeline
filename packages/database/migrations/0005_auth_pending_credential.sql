-- 0005_auth_pending_credential: defect D2 (pre-registration hijack). An unverified account never holds a usable credential:
-- users.password_hash stays NULL until email verification, and each email_verify token carries the scrypt hash (and display
-- name) submitted in the SAME registration request. verify-email re-checks the password against that hash, so a link mailed to
-- the real mailbox owner can only activate the password the verifier knows, never one chosen by a different party.
-- Executed by nexus_owner. Hand-written SQL per ADR-002. Existing grants on auth_tokens (nexus_app: SELECT, INSERT, UPDATE) cover the new columns.
ALTER TABLE auth_tokens ADD COLUMN pending_password_hash text;
ALTER TABLE auth_tokens ADD COLUMN pending_name text CHECK (pending_name IS NULL OR length(pending_name) BETWEEN 1 AND 200);
COMMENT ON COLUMN auth_tokens.pending_password_hash IS 'email_verify only: scrypt hash submitted with the registration that created this token; activated into users.password_hash on successful verification. NULL on legacy tokens (which can no longer verify).';
