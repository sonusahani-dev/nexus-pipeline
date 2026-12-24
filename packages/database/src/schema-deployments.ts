// Drizzle table definitions for the deployments tables of Phase 3 (owner: the deployments workstream). The hand-written SQL migration (0011) is the source of truth;
// keep this file in sync (integration tests exercise every column).
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Append-only deployment facts (no UPDATE/DELETE grant for any runtime role). */
export const deployments = pgTable('deployments', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  environmentId: uuid('environment_id').notNull(),
  serviceId: uuid('service_id'),
  eventId: uuid('event_id').notNull(),
  release: text('release').notNull(),
  status: text('status').notNull(),
  commitSha: text('commit_sha'),
  repository: text('repository'),
  previousRelease: text('previous_release'),
  url: text('url'),
  occurredAt: ts('occurred_at').notNull(),
  receivedAt: ts('received_at').notNull(),
  ingestRequestId: uuid('ingest_request_id'),
  flags: text('flags').array().notNull().default([]),
  attributes: jsonb('attributes').notNull().default({}),
  createdAt: ts('created_at').notNull().defaultNow(),
});
