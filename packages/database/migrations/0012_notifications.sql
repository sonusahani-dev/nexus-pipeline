-- 0012_notifications (Phase 3 task 3.13; docs/PHASE3-IMPLEMENTATION-PLAN.md B3.2; ADR-003 section 3). Executed by nexus_owner. Forward-only.
-- Contents: notification_channels (secrets encrypted, ciphertext columns NOT readable by nexus_app), notification_deliveries (idempotent per
-- (channel, dedup key), state machine), rule_channels, and channel_recipient_emails() (definer function: verified emails of members of the CURRENT
-- tenant only). Rollback note at the end of this file.
--
-- Deviations from the plan DDL (stronger, additive):
--  * two ciphertext columns with their own key ids: `config_encrypted` (webhook URL or email recipient ids) and `secret_encrypted` (webhook signing
--    secret). The API role can WRITE but never READ them, so a PATCH of the URL must not need the old secret: it only rewrites config_encrypted.
--  * both are nullable ONLY for a wiped channel (deleted, or its organization was deleted): the CHECK below makes "no ciphertext" unusable by construction.
--  * delivery states are queued / sending / retrying / delivered / failed / suppressed (owner task text); `type` is the plan's column name.

CREATE TABLE notification_channels (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid,                                     -- NULL = organization-wide routing scope
  type text NOT NULL CHECK (type IN ('email', 'webhook')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  config_encrypted bytea,                              -- AES-256-GCM envelope of {url} (webhook) or {recipient_user_ids} (email)
  key_id text CHECK (key_id IS NULL OR length(key_id) BETWEEN 1 AND 64),
  secret_encrypted bytea,                              -- AES-256-GCM envelope of the webhook signing secret (NULL for email)
  secret_key_id text CHECK (secret_key_id IS NULL OR length(secret_key_id) BETWEEN 1 AND 64),
  display_hint text NOT NULL CHECK (length(display_hint) <= 200),   -- non-secret: webhook host (masked) or "3 recipients"
  min_severity text NOT NULL DEFAULT 'high' CHECK (min_severity IN ('critical', 'high', 'medium', 'low')),
  event_kinds text[] NOT NULL DEFAULT '{created,reopened,severity_raised}' CHECK (event_kinds <@ ARRAY['created', 'reopened', 'severity_raised', 'resolved']::text[]),
  enabled boolean NOT NULL DEFAULT true,
  disabled_reason text CHECK (disabled_reason IN ('too_many_failures', 'organization_deleted', 'channel_deleted', 'manual')),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_success_at timestamptz,
  last_failure_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  wiped_at timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  CONSTRAINT notification_channels_key_pair_chk CHECK ((config_encrypted IS NULL) = (key_id IS NULL) AND (secret_encrypted IS NULL) = (secret_key_id IS NULL)),
  -- A channel without ciphertext is unusable by definition: only deleted or wiped channels may lack it.
  CONSTRAINT notification_channels_usable_chk CHECK (config_encrypted IS NOT NULL OR deleted_at IS NOT NULL OR wiped_at IS NOT NULL),
  CONSTRAINT notification_channels_wiped_disabled_chk CHECK (wiped_at IS NULL OR (enabled = false AND config_encrypted IS NULL AND secret_encrypted IS NULL))
);
CREATE UNIQUE INDEX notification_channels_name ON notification_channels (organization_id, name) WHERE deleted_at IS NULL;
CREATE INDEX notification_channels_routing ON notification_channels (organization_id, enabled) WHERE deleted_at IS NULL;
CREATE INDEX notification_channels_keyid ON notification_channels (organization_id, key_id) WHERE config_encrypted IS NOT NULL;

CREATE TABLE notification_deliveries (
  id uuid PRIMARY KEY,                                 -- = X-Nexus-Delivery-Id
  organization_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('incident', 'rule_firing', 'test')),
  event_type text NOT NULL CHECK (length(event_type) <= 64),   -- incident.created | incident.reopened | incident.severity_raised | incident.resolved | rule.fired | test
  subject_type text CHECK (subject_type IN ('incident', 'rule_firing')),
  subject_id uuid,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'retrying', 'delivered', 'failed', 'suppressed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,64}$'),   -- a generic code, never a response body or an address
  last_http_status integer CHECK (last_http_status IS NULL OR last_http_status BETWEEN 100 AND 599),
  skip_reason text CHECK (skip_reason IS NULL OR skip_reason ~ '^[a-z0-9_]{1,64}$'),
  dedup_key text NOT NULL CHECK (length(dedup_key) <= 200),
  payload jsonb NOT NULL CHECK (pg_column_size(payload) <= 262144),   -- the exact body signed and sent (ids and short labels only)
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (organization_id, channel_id, dedup_key),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, channel_id) REFERENCES notification_channels (organization_id, id),
  CONSTRAINT notification_deliveries_sent_chk CHECK ((state = 'delivered') = (sent_at IS NOT NULL))
);
CREATE INDEX notification_deliveries_channel_time ON notification_deliveries (organization_id, channel_id, created_at DESC, id DESC);
CREATE INDEX notification_deliveries_subject ON notification_deliveries (organization_id, subject_type, subject_id);
CREATE INDEX notification_deliveries_created ON notification_deliveries (created_at);
CREATE INDEX notification_deliveries_active ON notification_deliveries (state, updated_at) WHERE state IN ('queued', 'sending', 'retrying');

CREATE TABLE rule_channels (
  organization_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, rule_id, channel_id),
  FOREIGN KEY (organization_id, rule_id) REFERENCES rules (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, channel_id) REFERENCES notification_channels (organization_id, id)
);
CREATE INDEX rule_channels_channel ON rule_channels (organization_id, channel_id);

-- ============================== RLS (fail closed, forced even for the owner) ==============================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notification_channels', 'notification_deliveries', 'rule_channels'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ============================== privileges ==============================
REVOKE ALL ON notification_channels, notification_deliveries, rule_channels FROM PUBLIC;

-- nexus_app: metadata columns ONLY. config_encrypted, key_id, secret_encrypted and secret_key_id can be written (create, URL change, rotate, wipe) but never read back.
GRANT SELECT (id, organization_id, project_id, type, name, display_hint, min_severity, event_kinds, enabled, disabled_reason, consecutive_failures,
              last_success_at, last_failure_at, created_by, created_at, updated_at, version, deleted_at, wiped_at) ON notification_channels TO nexus_app;
GRANT INSERT ON notification_channels TO nexus_app;
GRANT UPDATE (project_id, name, display_hint, min_severity, event_kinds, enabled, disabled_reason, consecutive_failures, config_encrypted, key_id, secret_encrypted, secret_key_id,
              version, updated_at, deleted_at, wiped_at) ON notification_channels TO nexus_app;
-- nexus_worker: reads everything (it decrypts), updates only health counters, enablement and re-encryption columns.
GRANT SELECT ON notification_channels TO nexus_worker;
GRANT UPDATE (consecutive_failures, last_success_at, last_failure_at, enabled, disabled_reason, config_encrypted, key_id, secret_encrypted, secret_key_id, updated_at) ON notification_channels TO nexus_worker;

-- deliveries: the API reads history (not the payload) and inserts test sends; the worker drives the state machine. No runtime DELETE (purge function, 0013).
GRANT SELECT (id, organization_id, channel_id, kind, event_type, subject_type, subject_id, state, attempts, next_attempt_at, last_error, last_http_status, skip_reason, dedup_key, created_at, updated_at, sent_at) ON notification_deliveries TO nexus_app;
GRANT INSERT ON notification_deliveries TO nexus_app;
GRANT SELECT, INSERT ON notification_deliveries TO nexus_worker;
GRANT UPDATE (state, attempts, next_attempt_at, last_error, last_http_status, skip_reason, updated_at, sent_at) ON notification_deliveries TO nexus_worker;

GRANT SELECT, INSERT, DELETE ON rule_channels TO nexus_app;
GRANT SELECT ON rule_channels TO nexus_worker;

-- ============================== channel_recipient_emails(): verified emails of members of the CURRENT tenant only ==============================
-- users is a global table (no RLS) and nexus_worker has no grant on it. Instead of widening the worker, a definer function (owner nexus_definer,
-- NOBYPASSRLS) answers exactly one question: "which of these user ids are verified, enabled members of THE ORGANIZATION IN THE CALLER'S TENANT CONTEXT,
-- and what are their emails". A caller whose app.org_id differs from p_org gets nothing; it can never look up an arbitrary user.
GRANT SELECT (id, email, email_verified_at, disabled_at) ON users TO nexus_definer;
GRANT SELECT (organization_id, user_id) ON organization_members TO nexus_definer;
CREATE POLICY recipient_definer ON organization_members FOR SELECT TO nexus_definer USING (true);
-- organizations (id, deleted_at) is already readable by nexus_definer (0006, policy enum_definer).

CREATE FUNCTION public.channel_recipient_emails(p_org uuid, p_user_ids uuid[])
RETURNS TABLE (user_id uuid, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT u.id, u.email
  FROM public.organization_members AS m
  JOIN public.users AS u ON u.id = m.user_id
  JOIN public.organizations AS o ON o.id = m.organization_id
  WHERE p_org IS NOT NULL
    AND p_org = nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid
    AND m.organization_id = p_org
    AND m.user_id = ANY (p_user_ids)
    AND o.deleted_at IS NULL
    AND u.email_verified_at IS NOT NULL
    AND u.disabled_at IS NULL
  LIMIT 50
$$;
ALTER FUNCTION public.channel_recipient_emails(uuid, uuid[]) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.channel_recipient_emails(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.channel_recipient_emails(uuid, uuid[]) TO nexus_app, nexus_worker;

-- ============================== rollback note ==============================
-- Forward-only runner; a rollback is a NEW migration: DROP FUNCTION public.channel_recipient_emails(uuid, uuid[]); DROP POLICY recipient_definer ON organization_members;
-- REVOKE SELECT (id, email, email_verified_at, disabled_at) ON users FROM nexus_definer; REVOKE SELECT (organization_id, user_id) ON organization_members FROM nexus_definer;
-- DROP TABLE rule_channels, notification_deliveries, notification_channels. Safe only while no channel secret needs to survive.
