-- 0003_identity_tenancy_audit_quota: Phase 2 foundation (ADR-008, SECURITY.md 3-4, DATABASE.md 4).
-- Global identity tables (no organization_id, no RLS, minimal grants), organization membership with user-context RLS,
-- invitations (pre-tenant token lookup through a SECURITY DEFINER function), append-only audit log, quotas and usage.
-- Executed by nexus_owner. Hand-written SQL per ADR-002.

-- ============================== global identity (accessed only by the identity module) ==============================
CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  email_verified_at timestamptz,
  password_hash text,                       -- self-describing scrypt string (ADR-008); NULL reserved for future OAuth-only users
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
CREATE UNIQUE INDEX users_email_key ON users (email);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id),
  token_hash bytea NOT NULL UNIQUE,         -- SHA-256 of the 256-bit opaque cookie token; the token itself is never stored
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  idle_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,          -- absolute expiry
  revoked_at timestamptz,
  user_agent text,
  ip inet,
  last_org_id uuid                          -- convenience for redirects only; NEVER used as authorization
);
CREATE INDEX user_sessions_user ON user_sessions (user_id);

CREATE TABLE auth_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id),
  kind text NOT NULL CHECK (kind IN ('email_verify', 'password_reset')),
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_tokens_user_kind ON auth_tokens (user_id, kind);

-- Login throttling without Redis (SECURITY.md 3): one row per throttle key ('acct:<sha256(email)>' or 'ip:<addr>').
CREATE TABLE auth_throttle (
  key text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz
);

-- Security events that have no organization (login success/failure, logout, reset...). Append-only for runtime roles.
CREATE TABLE auth_events (
  id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid,
  event text NOT NULL,
  ip inet,
  user_agent text,
  request_id text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX auth_events_user_time ON auth_events (user_id, occurred_at DESC);

-- ============================== membership and invitations ==============================
CREATE TABLE organization_members (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'engineer', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id),
  UNIQUE (organization_id, id)
);
CREATE INDEX organization_members_user ON organization_members (user_id);

CREATE TABLE invitations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('admin', 'engineer', 'viewer')),   -- ownership is transferred explicitly, never invited
  token_hash bytea NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id),
  revoked_at timestamptz,
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX invitations_one_pending ON invitations (organization_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ============================== audit log (append-only) ==============================
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'system', 'api_key', 'ai')),
  actor_id uuid,
  action text NOT NULL,
  target_type text,
  target_id text,
  request_id text,
  ip inet,
  user_agent text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_logs_org_time ON audit_logs (organization_id, occurred_at DESC);
CREATE INDEX audit_logs_org_target ON audit_logs (organization_id, target_type, target_id);

CREATE FUNCTION public.audit_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = '42501'; END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION public.audit_logs_immutable();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_immutable();

-- ============================== quotas and usage ==============================
CREATE TABLE quotas (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  project_id uuid,                          -- NULL = organization-wide row
  events_per_second integer CHECK (events_per_second > 0),
  burst integer CHECK (burst > 0),
  monthly_events bigint CHECK (monthly_events >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);
CREATE UNIQUE INDEX quotas_scope ON quotas (organization_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE usage_counters (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  period date NOT NULL,                     -- first day of the UTC month
  events_accepted bigint NOT NULL DEFAULT 0,
  events_rejected bigint NOT NULL DEFAULT 0,
  bytes_accepted bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, period),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);

-- ============================== RLS ==============================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['organization_members', 'invitations', 'audit_logs', 'quotas', 'usage_counters'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- A user may SEE their own membership rows (and so the organizations they belong to) with only app.user_id set; they can
-- never WRITE through this path (writes need the tenant policy above, i.e. a membership-verified app.org_id).
CREATE POLICY self_read ON organization_members FOR SELECT
  USING (user_id = (SELECT nullif(current_setting('app.user_id', true), '')::uuid));
CREATE POLICY member_read ON organizations FOR SELECT
  USING (id IN (SELECT organization_id FROM organization_members WHERE user_id = (SELECT nullif(current_setting('app.user_id', true), '')::uuid)));

-- ============================== privileges ==============================
REVOKE ALL ON users, user_sessions, auth_tokens, auth_throttle, auth_events, organization_members, invitations, audit_logs, quotas, usage_counters FROM PUBLIC;

-- identity (global tables): API runtime only; the worker may purge expired rows
GRANT SELECT, INSERT, UPDATE ON users, user_sessions, auth_tokens, auth_throttle TO nexus_app;
GRANT SELECT, INSERT ON auth_events TO nexus_app;
GRANT SELECT, DELETE ON user_sessions, auth_tokens, auth_throttle TO nexus_worker;

-- tenancy
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_members TO nexus_app;
GRANT SELECT, INSERT, UPDATE ON invitations TO nexus_app;
GRANT INSERT, UPDATE (name, deleted_at) ON organizations TO nexus_app;
GRANT INSERT, UPDATE ON projects TO nexus_app;
GRANT INSERT ON environments TO nexus_app;
GRANT INSERT ON api_keys TO nexus_app;
GRANT UPDATE (status, revoke_at, revoked_at) ON api_keys TO nexus_app;

-- audit: INSERT and SELECT only (append-only), API and worker
GRANT SELECT, INSERT ON audit_logs TO nexus_app, nexus_worker;

-- quotas are set by the platform operator (nexus_owner / future admin tooling), read by the runtime; usage is written by the API
GRANT SELECT ON quotas TO nexus_app, nexus_worker;
GRANT SELECT, INSERT, UPDATE ON usage_counters TO nexus_app;
GRANT SELECT ON usage_counters TO nexus_worker;

-- ============================== pre-tenant invitation lookup ==============================
-- The invitee is not yet a member, so the token cannot be resolved inside a tenant context. Same pattern as
-- auth_lookup_api_key (ADR-003 3.4): a SECURITY DEFINER function owned by nexus_definer that reads only these columns.
GRANT SELECT (id, organization_id, email, role, token_hash, expires_at, accepted_at, revoked_at) ON invitations TO nexus_definer;
CREATE POLICY auth_lookup_definer ON invitations FOR SELECT TO nexus_definer USING (true);

CREATE FUNCTION public.auth_lookup_invitation(p_token_hash bytea)
RETURNS TABLE (invitation_id uuid, organization_id uuid, email text, role text, expires_at timestamptz, accepted_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.id, i.organization_id, i.email, i.role, i.expires_at, i.accepted_at, i.revoked_at
  FROM public.invitations AS i
  WHERE i.token_hash = p_token_hash
$$;
ALTER FUNCTION public.auth_lookup_invitation(bytea) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.auth_lookup_invitation(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_lookup_invitation(bytea) TO nexus_app;
