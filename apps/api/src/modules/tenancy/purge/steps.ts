/**
 * Purge steps (task 3.17): one entry per tenant-scoped table, in DEPENDENCY ORDER (children before parents, so the composite foreign keys never
 * block a delete). Every table in the public schema that has an `organization_id` column must appear in PURGE_STEPS or PURGE_EXEMPTIONS: the
 * table-coverage test reads the catalog and fails when a new tenant table has neither. Table and column names are constants of this file (never
 * input), so they are interpolated into SQL as identifiers.
 *
 * Authorization lives in the database (migration 0015): the worker role has DELETE on each of these tables only through a RESTRICTIVE policy that
 * passes while the organization is soft-deleted, on top of the tenant_isolation policy.
 */
export interface PurgeStep {
  readonly table: string;
  /** Primary key columns: batches delete `WHERE (pk) IN (SELECT pk ... LIMIT n)` (ctid is not unique across partitions). */
  readonly pk: readonly string[];
  /** Partitioned parent: deleted through the parent (grants/policies were created as nexus_partitioner). */
  readonly partitioned?: true;
}

export const PURGE_STEPS: readonly PurgeStep[] = [
  // rules family (rule_firings reference incidents and rules, so they go first)
  { table: 'rule_channels', pk: ['organization_id', 'rule_id', 'channel_id'] },
  { table: 'rule_environments', pk: ['organization_id', 'rule_id', 'environment_id'] },
  { table: 'rule_state', pk: ['organization_id', 'rule_id', 'environment_id'] },
  { table: 'rule_firings', pk: ['id'] },
  // notifications (deliveries reference channels)
  { table: 'notification_deliveries', pk: ['id'] },
  // incidents and children
  { table: 'incident_comments', pk: ['id'] },
  { table: 'incident_links', pk: ['id'] },
  { table: 'incident_events', pk: ['id'] },
  { table: 'incidents', pk: ['id'] },
  { table: 'incident_counters', pk: ['organization_id'] },
  // relationships and releases
  { table: 'service_dependencies', pk: ['id'] },
  { table: 'deployments', pk: ['id'] },
  // partitioned telemetry and its parents (events reference groups; points reference series)
  { table: 'error_events', pk: ['occurred_at', 'id'], partitioned: true },
  { table: 'error_groups', pk: ['id'] },
  { table: 'log_records', pk: ['occurred_at', 'id'], partitioned: true },
  { table: 'metric_points', pk: ['organization_id', 'series_id', 'occurred_at', 'event_id'], partitioned: true },
  { table: 'metric_series', pk: ['id'] },
  { table: 'ingest_requests', pk: ['received_at', 'id'], partitioned: true },
  { table: 'ingest_idempotency', pk: ['organization_id', 'project_id', 'idempotency_key'] },
  // accounting
  { table: 'quotas', pk: ['id'] },
  { table: 'usage_counters', pk: ['organization_id', 'project_id', 'period'] },
  // credentials and automation definitions
  { table: 'api_keys', pk: ['id'] },
  { table: 'notification_channels', pk: ['id'] },
  { table: 'rules', pk: ['id'] },
  // catalog (services, environments, projects are referenced by everything above)
  { table: 'services', pk: ['id'] },
  { table: 'environments', pk: ['id'] },
  // identity of the tenant
  { table: 'invitations', pk: ['id'] },
  { table: 'organization_members', pk: ['id'] },
  { table: 'projects', pk: ['id'] },
];

/**
 * Tables with an organization_id column that the purge deliberately does NOT empty. Each needs a written reason.
 * Adding a table here instead of a step is a decision for the reviewer, which is the point of the coverage test.
 */
export const PURGE_EXEMPTIONS: Readonly<Record<string, string>> = {
  audit_logs: 'append-only (immutability trigger, no DELETE grant). Audit retention for deleted organizations is a pending OWNER DECISION (3.17a): preserved. It also references organizations(id), so the organization row is kept as a tombstone (organizations.data_purged_at).',
};

export const PURGE_TABLES: readonly string[] = PURGE_STEPS.map((s) => s.table);
