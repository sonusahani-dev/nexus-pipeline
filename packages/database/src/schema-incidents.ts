// Drizzle table definitions for the incidents tables of Phase 3 (owner: the incidents workstream). The hand-written SQL migration (0007) is the source of truth;
// keep this file in sync (integration tests exercise every column). Generated columns (severity_rank, ref_key) are read-only here.
import { sql } from 'drizzle-orm';
import { bigint, integer, jsonb, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const incidentCounters = pgTable('incident_counters', {
  organizationId: uuid('organization_id').primaryKey(),
  lastNumber: bigint('last_number', { mode: 'number' }).notNull().default(0),
});

export const incidents = pgTable('incidents', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id'),
  number: bigint('number', { mode: 'number' }).notNull(),
  title: text('title').notNull(),
  summary: text('summary'),
  status: text('status').notNull().default('triggered'),
  severity: text('severity').notNull(),
  /** GENERATED ALWAYS (never insert or update it). */
  severityRank: smallint('severity_rank').generatedAlwaysAs(sql`CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`),
  createdByType: text('created_by_type').notNull(),
  createdById: uuid('created_by_id'),
  assigneeUserId: uuid('assignee_user_id'),
  correlationKey: text('correlation_key').notNull(),
  originDedupKey: text('origin_dedup_key'),
  idempotencyKey: text('idempotency_key'),
  openedAt: ts('opened_at').notNull().defaultNow(),
  firstSignalAt: ts('first_signal_at').notNull().defaultNow(),
  lastSignalAt: ts('last_signal_at').notNull().defaultNow(),
  resolvedAt: ts('resolved_at'),
  resolutionType: text('resolution_type'),
  resolutionNote: text('resolution_note'),
  postmortem: text('postmortem'),
  postmortemAt: ts('postmortem_at'),
  reopenedCount: integer('reopened_count').notNull().default(0),
  lastReopenedAt: ts('last_reopened_at'),
  suppressedUntil: ts('suppressed_until'),
  suppressReason: text('suppress_reason'),
  version: integer('version').notNull().default(1),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const incidentEvents = pgTable('incident_events', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  incidentId: uuid('incident_id').notNull(),
  occurredAt: ts('occurred_at').notNull().defaultNow(),
  actorType: text('actor_type').notNull(),
  actorId: uuid('actor_id'),
  kind: text('kind').notNull(),
  data: jsonb('data').notNull().default({}),
  dedupKey: text('dedup_key'),
});

export const incidentComments = pgTable('incident_comments', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  incidentId: uuid('incident_id').notNull(),
  authorId: uuid('author_id').notNull(),
  body: text('body').notNull(),
  idempotencyKey: text('idempotency_key'),
  createdAt: ts('created_at').notNull().defaultNow(),
  editedAt: ts('edited_at'),
  deletedAt: ts('deleted_at'),
  deletedBy: uuid('deleted_by'),
});

export const incidentLinks = pgTable('incident_links', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  incidentId: uuid('incident_id').notNull(),
  kind: text('kind').notNull(),
  refId: uuid('ref_id'),
  refText: text('ref_text'),
  /** GENERATED ALWAYS (coalesce(ref_id::text, ref_text)); never insert or update it. */
  refKey: text('ref_key').generatedAlwaysAs(sql`coalesce(ref_id::text, ref_text)`),
  reason: text('reason').notNull(),
  correlator: text('correlator').notNull(),
  correlatorVersion: integer('correlator_version').notNull().default(1),
  evidence: jsonb('evidence').notNull(),
  addedByType: text('added_by_type').notNull(),
  addedById: uuid('added_by_id'),
  addedAt: ts('added_at').notNull().defaultNow(),
  removedAt: ts('removed_at'),
  removedBy: uuid('removed_by'),
});
