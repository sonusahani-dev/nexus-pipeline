// Drizzle table definitions for the logs tables of Phase 3 (owner: the logs workstream). The hand-written SQL migration (0010) is the source of truth;
// keep this file in sync (integration tests exercise every column).
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const logRecords = pgTable('log_records', {
  id: uuid('id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id').notNull(),
  ingestRequestId: uuid('ingest_request_id').notNull(),
  eventId: uuid('event_id').notNull(),
  occurredAt: ts('occurred_at').notNull(),
  receivedAt: ts('received_at').notNull(),
  severity: text('severity').notNull(),
  message: text('message').notNull(),
  body: jsonb('body'),
  logger: text('logger'),
  traceId: text('trace_id'),
  spanId: text('span_id'),
  release: text('release'),
  attributes: jsonb('attributes').notNull().default({}),
  flags: text('flags').array().notNull().default([]),
});
