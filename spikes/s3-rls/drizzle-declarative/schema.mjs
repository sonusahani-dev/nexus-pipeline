// Can Drizzle declare the NEXUS tenant policy declaratively? (spike check, no DB involved)
import { sql } from 'drizzle-orm';
import { pgTable, pgPolicy, uuid, text, timestamp, foreignKey, unique, index } from 'drizzle-orm/pg-core';

const orgCtx = sql`(SELECT nullif(current_setting('app.org_id', true), '')::uuid)`;

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
  },
  (t) => [
    unique('projects_org_slug').on(t.organizationId, t.slug),
    unique('projects_org_id').on(t.organizationId, t.id),
    pgPolicy('tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`${t.organizationId} = ${orgCtx}`,
      withCheck: sql`${t.organizationId} = ${orgCtx}`,
    }),
  ],
).enableRLS();

export const errorEvents = pgTable(
  'error_events',
  {
    id: uuid('id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    projectId: uuid('project_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    message: text('message'),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    index('error_events_org_proj_time').on(t.organizationId, t.projectId, t.occurredAt.desc()),
    pgPolicy('tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`${t.organizationId} = ${orgCtx}`,
      withCheck: sql`${t.organizationId} = ${orgCtx}`,
    }),
  ],
).enableRLS();
