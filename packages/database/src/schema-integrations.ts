// Drizzle table definitions for Phase 6 Integrations (migration 0019 is the source of truth).
import { boolean, customType, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const integrations = pgTable('integrations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  configEncrypted: bytea('config_encrypted'),
  keyId: text('key_id'),
  displayHint: text('display_hint').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
});

export const githubCommitContexts = pgTable('github_commit_contexts', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  deploymentId: uuid('deployment_id'),
  repository: text('repository').notNull(),
  commitSha: text('commit_sha').notNull(),
  previousSha: text('previous_sha'),
  compareUrl: text('compare_url'),
  commitSummary: text('commit_summary'),
  filesChanged: integer('files_changed').notNull().default(0),
  createdAt: ts('created_at').notNull().defaultNow(),
});
