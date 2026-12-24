// Drizzle table definitions for the notifications tables of Phase 3 (owner: the notifications workstream; migration 0012 is the source of truth).
// COLUMN PRIVILEGES: nexus_app has NO SELECT on config_encrypted, key_id, secret_encrypted, secret_key_id (and none on notification_deliveries.payload).
// Never use `tx.select().from(notificationChannels)` as nexus_app: `select *` fails with "permission denied". Repositories use the explicit column
// lists exported below (a test enforces it).
import { sql } from 'drizzle-orm';
import { boolean, customType, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const notificationChannels = pgTable('notification_channels', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id'),
  type: text('type').notNull(),
  name: text('name').notNull(),
  configEncrypted: bytea('config_encrypted'),
  keyId: text('key_id'),
  secretEncrypted: bytea('secret_encrypted'),
  secretKeyId: text('secret_key_id'),
  displayHint: text('display_hint').notNull(),
  minSeverity: text('min_severity').notNull().default('high'),
  eventKinds: text('event_kinds').array().notNull().default(sql`'{created,reopened,severity_raised}'`),
  enabled: boolean('enabled').notNull().default(true),
  disabledReason: text('disabled_reason'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true, mode: 'date' }),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true, mode: 'date' }),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  version: integer('version').notNull().default(1),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  wipedAt: timestamp('wiped_at', { withTimezone: true, mode: 'date' }),
});

export const notificationDeliveries = pgTable('notification_deliveries', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  kind: text('kind').notNull(),
  eventType: text('event_type').notNull(),
  subjectType: text('subject_type'),
  subjectId: uuid('subject_id'),
  state: text('state').notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  lastHttpStatus: integer('last_http_status'),
  skipReason: text('skip_reason'),
  dedupKey: text('dedup_key').notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
});

export const ruleChannels = pgTable('rule_channels', {
  organizationId: uuid('organization_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

/** Metadata columns nexus_app may read (matches the column-level GRANT SELECT of migration 0012). Spread into `tx.select({ ... })`. */
export const channelMetadataColumns = {
  id: notificationChannels.id, organizationId: notificationChannels.organizationId, projectId: notificationChannels.projectId, type: notificationChannels.type,
  name: notificationChannels.name, displayHint: notificationChannels.displayHint, minSeverity: notificationChannels.minSeverity, eventKinds: notificationChannels.eventKinds,
  enabled: notificationChannels.enabled, disabledReason: notificationChannels.disabledReason, consecutiveFailures: notificationChannels.consecutiveFailures,
  lastSuccessAt: notificationChannels.lastSuccessAt, lastFailureAt: notificationChannels.lastFailureAt, createdBy: notificationChannels.createdBy,
  createdAt: notificationChannels.createdAt, updatedAt: notificationChannels.updatedAt, version: notificationChannels.version, deletedAt: notificationChannels.deletedAt,
  wipedAt: notificationChannels.wipedAt,
} as const;

/** Delivery columns nexus_app may read (everything except `payload`). */
export const deliveryHistoryColumns = {
  id: notificationDeliveries.id, channelId: notificationDeliveries.channelId, kind: notificationDeliveries.kind, eventType: notificationDeliveries.eventType,
  subjectType: notificationDeliveries.subjectType, subjectId: notificationDeliveries.subjectId, state: notificationDeliveries.state, attempts: notificationDeliveries.attempts,
  nextAttemptAt: notificationDeliveries.nextAttemptAt, lastError: notificationDeliveries.lastError, lastHttpStatus: notificationDeliveries.lastHttpStatus,
  skipReason: notificationDeliveries.skipReason, createdAt: notificationDeliveries.createdAt, updatedAt: notificationDeliveries.updatedAt, sentAt: notificationDeliveries.sentAt,
} as const;
