-- 0009 (Phase 3 task 3.8 follow-up): let the API role reset evaluation state when a rule's params, window or interval change.
-- Migration 0006 granted nexus_app only SELECT on rule_state; PATCH /rules/:id must restart a rule's per-environment state (hysteresis,
-- cooldown, last value) when the definition changes, otherwise stale state would silently apply to a different rule. DELETE only, tenant-scoped
-- by the existing FORCE RLS policy (tenant_isolation); the worker keeps SELECT/INSERT/UPDATE and still cannot delete.
GRANT DELETE ON rule_state TO nexus_app;
-- Rollback note: REVOKE DELETE ON rule_state FROM nexus_app (rule PATCH then falls back to stale-state detection via last_evaluated_at < rules.updated_at).
