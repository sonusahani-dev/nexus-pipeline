// Drizzle table definitions for the metrics tables (task 3.15). The hand-written SQL migration (0014) is the source of truth; keep in sync.
import { doublePrecision, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const metricSeries = pgTable('metric_series', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  unit: text('unit'),
  attributeHash: text('attribute_hash').notNull(),
  attributes: jsonb('attributes').notNull().default({}),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
});

export const metricPoints = pgTable('metric_points', {
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  seriesId: uuid('series_id').notNull(),
  occurredAt: ts('occurred_at').notNull(),
  eventId: uuid('event_id').notNull(),
  receivedAt: ts('received_at').notNull(),
  ingestRequestId: uuid('ingest_request_id').notNull(),
  value: doublePrecision('value').notNull(),
});
