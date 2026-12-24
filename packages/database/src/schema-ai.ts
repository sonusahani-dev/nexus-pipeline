// Drizzle table definitions for Phase 5 AI Investigation (migration 0018 is the source of truth).
import { boolean, doublePrecision, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const aiInvestigations = pgTable('ai_investigations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  incidentId: uuid('incident_id').notNull(),
  status: text('status').notNull().default('queued'),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  promptVersion: text('prompt_version').notNull(),
  schemaVersion: text('schema_version').notNull(),
  packHash: text('pack_hash'),
  pack: jsonb('pack'),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  costUsd: doublePrecision('cost_usd').notNull().default(0),
  callsUsed: integer('calls_used').notNull().default(0),
  summary: text('summary'),
  insufficientEvidence: boolean('insufficient_evidence').notNull().default(false),
  evidenceStrength: jsonb('evidence_strength'),
  validationStats: jsonb('validation_stats'),
  failureReason: text('failure_reason'),
  requestedBy: uuid('requested_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  startedAt: ts('started_at'),
  completedAt: ts('completed_at'),
  cancelledAt: ts('cancelled_at'),
});

export const aiFindings = pgTable('ai_findings', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  investigationId: uuid('investigation_id').notNull(),
  kind: text('kind').notNull(),
  statement: text('statement').notNull(),
  rank: integer('rank'),
  evidenceIds: text('evidence_ids').array().notNull(),
  contradictingEvidenceIds: text('contradicting_evidence_ids').array().notNull(),
  quotedValues: jsonb('quoted_values').notNull().default([]),
  gaps: text('gaps').array().notNull(),
  evidenceStrength: jsonb('evidence_strength'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const aiRecommendations = pgTable('ai_recommendations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  investigationId: uuid('investigation_id').notNull(),
  hypothesisId: uuid('hypothesis_id').notNull(),
  text: text('text').notNull(),
  risk: text('risk').notNull(),
  status: text('status').notNull().default('proposed'),
  decidedBy: uuid('decided_by'),
  decisionNote: text('decision_note'),
  decidedAt: ts('decided_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});
