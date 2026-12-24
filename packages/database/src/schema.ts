// Drizzle table definitions for typed queries. The hand-written SQL in ../migrations is the SOURCE OF TRUTH for
// constraints, RLS, grants, functions and partitions; keep these in sync (the integration tests exercise every column).
import { bigint, boolean, customType, doublePrecision, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
  /** Set by the purge-organization job (0015) once every tenant table is emptied; the row stays as a tombstone because audit_logs is preserved. */
  dataPurgedAt: ts('data_purged_at'),
});

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  archivedAt: ts('archived_at'),
});

export const environments = pgTable('environments', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  name: text('name').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const services = pgTable('services', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  name: text('name').notNull(),
  technology: text('technology'),
  metadata: jsonb('metadata').notNull().default({}),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  secretHash: bytea('secret_hash').notNull(),
  status: text('status').notNull().default('active'),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastUsedAt: ts('last_used_at'),
  revokeAt: ts('revoke_at'),
  revokedAt: ts('revoked_at'),
});

export const errorGroups = pgTable('error_groups', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  fpVersion: text('fp_version').notNull(),
  type: text('type').notNull(),
  title: text('title'),
  culprit: text('culprit'),
  status: text('status').notNull().default('unresolved'),
  firstSeenAt: ts('first_seen_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull(),
  occurrenceCount: bigint('occurrence_count', { mode: 'number' }).notNull().default(0),
  createdAt: ts('created_at').notNull().defaultNow(),
  // lifecycle (migration 0006; FD-5 edit 1)
  regressed: boolean('regressed').notNull().default(false),
  regressedAt: ts('regressed_at'),
  resolvedAt: ts('resolved_at'),
  resolvedBy: uuid('resolved_by'),
  resolvedInRelease: text('resolved_in_release'),
  ignoredUntil: ts('ignored_until'),
  // release tracking (migration 0011; FD-5 edit 2)
  firstSeenRelease: text('first_seen_release'),
  lastSeenRelease: text('last_seen_release'),
});

export const ingestIdempotency = pgTable('ingest_idempotency', {
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestId: uuid('request_id').notNull(),
  requestReceivedAt: ts('request_received_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const ingestRequests = pgTable('ingest_requests', {
  id: uuid('id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  apiKeyId: uuid('api_key_id').notNull(),
  source: text('source').notNull(),
  receivedAt: ts('received_at').notNull(),
  payload: jsonb('payload').notNull(),
  payloadBytes: integer('payload_bytes').notNull(),
  eventCount: integer('event_count').notNull(),
  processedAt: ts('processed_at'),
  processAttempts: integer('process_attempts').notNull().default(0),
});

export const errorEvents = pgTable('error_events', {
  id: uuid('id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id').notNull(),
  groupId: uuid('group_id').notNull(),
  eventId: uuid('event_id').notNull(),
  ingestRequestId: uuid('ingest_request_id').notNull(),
  occurredAt: ts('occurred_at').notNull(),
  receivedAt: ts('received_at').notNull(),
  release: text('release'),
  severity: text('severity').notNull(),
  type: text('type').notNull(),
  message: text('message'),
  handled: boolean('handled').notNull().default(true),
  frames: jsonb('frames'),
  traceId: text('trace_id'),
  spanId: text('span_id'),
  attributes: jsonb('attributes').notNull().default({}),
  flags: text('flags').array().notNull().default([]),
});

// ---- Phase 2 (migration 0003) ----
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull(),
  emailVerifiedAt: ts('email_verified_at'),
  passwordHash: text('password_hash'),
  name: text('name').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  disabledAt: ts('disabled_at'),
});

export const userSessions = pgTable('user_sessions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  idleExpiresAt: ts('idle_expires_at').notNull(),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
  userAgent: text('user_agent'),
  ip: text('ip'),
  lastOrgId: uuid('last_org_id'),
});

export const authTokens = pgTable('auth_tokens', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  kind: text('kind').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const authThrottle = pgTable('auth_throttle', {
  key: text('key').primaryKey(),
  failures: integer('failures').notNull().default(0),
  windowStartedAt: ts('window_started_at').notNull().defaultNow(),
  blockedUntil: ts('blocked_until'),
});

export const authEvents = pgTable('auth_events', {
  id: uuid('id').primaryKey(),
  occurredAt: ts('occurred_at').notNull().defaultNow(),
  userId: uuid('user_id'),
  event: text('event').notNull(),
  ip: text('ip'),
  userAgent: text('user_agent'),
  requestId: text('request_id'),
  data: jsonb('data').notNull().default({}),
});

export const organizationMembers = pgTable('organization_members', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const invitations = pgTable('invitations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  email: text('email').notNull(),
  role: text('role').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  invitedBy: uuid('invited_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  acceptedBy: uuid('accepted_by'),
  revokedAt: ts('revoked_at'),
});

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  occurredAt: ts('occurred_at').notNull().defaultNow(),
  actorType: text('actor_type').notNull(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  requestId: text('request_id'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  data: jsonb('data').notNull().default({}),
});

export const quotas = pgTable('quotas', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id'),
  eventsPerSecond: integer('events_per_second'),
  burst: integer('burst'),
  monthlyEvents: bigint('monthly_events', { mode: 'number' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const usageCounters = pgTable('usage_counters', {
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  period: text('period').notNull(),
  eventsAccepted: bigint('events_accepted', { mode: 'number' }).notNull().default(0),
  eventsRejected: bigint('events_rejected', { mode: 'number' }).notNull().default(0),
  bytesAccepted: bigint('bytes_accepted', { mode: 'number' }).notNull().default(0),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---- Phase 3 (migration 0006): rules ----
export const rules = pgTable('rules', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  serviceId: uuid('service_id'),
  name: text('name').notNull(),
  description: text('description'),
  enabled: boolean('enabled').notNull().default(true),
  conditionType: text('condition_type').notNull(),
  params: jsonb('params').notNull(),
  paramsVersion: integer('params_version').notNull().default(1),
  windowSeconds: integer('window_seconds'),
  evalIntervalSeconds: integer('eval_interval_seconds'),
  severity: text('severity').notNull(),
  correlationScope: text('correlation_scope').notNull().default('service'),
  cooldownSeconds: integer('cooldown_seconds').notNull().default(300),
  actions: jsonb('actions').notNull(),
  version: integer('version').notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
});

export const ruleEnvironments = pgTable('rule_environments', {
  organizationId: uuid('organization_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
});

export const ruleState = pgTable('rule_state', {
  organizationId: uuid('organization_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  state: text('state').notNull().default('ok'),
  consecutiveOk: integer('consecutive_ok').notNull().default(0),
  lastEvaluatedAt: ts('last_evaluated_at'),
  lastFiredAt: ts('last_fired_at'),
  cooldownUntil: ts('cooldown_until'),
  lastValue: doublePrecision('last_value'),
});

export const ruleFirings = pgTable('rule_firings', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  kind: text('kind').notNull(),
  firedAt: ts('fired_at').notNull().defaultNow(),
  windowStart: ts('window_start'),
  windowEnd: ts('window_end'),
  observedValue: doublePrecision('observed_value'),
  subjectType: text('subject_type'),
  subjectId: uuid('subject_id'),
  dedupKey: text('dedup_key').notNull(),
  incidentId: uuid('incident_id'),
  details: jsonb('details').notNull().default({}),
});

// Phase 3 feature table files (one per workstream, to keep parallel work conflict-free)
export * from './schema-rules.js';
export * from './schema-incidents.js';
export * from './schema-dependencies.js';
export * from './schema-logs.js';
export * from './schema-deployments.js';
export * from './schema-notifications.js';
export * from './schema-metrics.js';
export * from './schema-ai.js';
export * from './schema-integrations.js';
