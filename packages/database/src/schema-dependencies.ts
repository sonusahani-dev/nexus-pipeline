// Drizzle table definitions for the dependencies tables of Phase 3 (owner: the dependencies workstream). The hand-written SQL migration (0008) is the
// source of truth; keep this file in sync (integration tests exercise every column).
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export interface DependencyEvidenceSample { via: 'peer_service_attr' | 'trace_cooccurrence'; trace_id?: string; event_id?: string; at: string }

export const serviceDependencies = pgTable('service_dependencies', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  sourceServiceId: uuid('source_service_id').notNull(),
  targetServiceId: uuid('target_service_id').notNull(),
  directed: boolean('directed').notNull().default(true),
  declared: boolean('declared').notNull().default(false),
  declaredBy: uuid('declared_by'),
  declaredAt: ts('declared_at'),
  declaredNote: text('declared_note'),
  observedCount: integer('observed_count').notNull().default(0),
  observedFirstAt: ts('observed_first_at'),
  observedLastAt: ts('observed_last_at'),
  observedVia: text('observed_via'),
  evidence: jsonb('evidence').$type<DependencyEvidenceSample[]>().notNull().default([]),
  status: text('status').notNull().default('active'),
  dismissedBy: uuid('dismissed_by'),
  dismissedAt: ts('dismissed_at'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});
