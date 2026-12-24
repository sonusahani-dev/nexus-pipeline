import { z } from 'zod';
import { CORRELATION_SCOPES, RULE_CONDITION_TYPES, RULE_LIMITS, RULE_SEVERITIES } from '@nexus/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidStr = z.string().regex(UUID_RE, 'must be a UUID');

export const actionsSchema = z.object({
  open_incident: z.boolean().optional(),
  notify: z.object({ channel_ids: z.array(uuidStr).max(RULE_LIMITS.maxChannelIds) }).strict().optional(),
}).strict();
export type ActionsInput = z.infer<typeof actionsSchema>;

const name = z.string().trim().min(1).max(RULE_LIMITS.nameMax);
const description = z.string().max(RULE_LIMITS.descriptionMax);
const environmentIds = z.array(uuidStr).max(RULE_LIMITS.maxEnvironmentIds);
const cooldown = z.number().int().min(RULE_LIMITS.cooldownMin).max(RULE_LIMITS.cooldownMax);

/**
 * Create body. STRICT: any other field (organization_id, created_by, version, id, state, ...) is a 400. `params`, `window_seconds` and
 * `eval_interval_seconds` are `unknown` here on purpose: their validity depends on condition_type, so the service validates them and
 * reports per-field 422 `invalid_params`.
 */
export const createRuleSchema = z.object({
  project_id: uuidStr,
  service_id: uuidStr.nullish(),
  environment_ids: environmentIds.optional(),
  name,
  description: description.nullish(),
  enabled: z.boolean().optional(),
  condition_type: z.enum(RULE_CONDITION_TYPES),
  params: z.unknown().optional(),
  window_seconds: z.unknown().optional(),
  eval_interval_seconds: z.unknown().optional(),
  severity: z.enum(RULE_SEVERITIES),
  correlation_scope: z.enum(CORRELATION_SCOPES).optional(),
  cooldown_seconds: cooldown.optional(),
  actions: actionsSchema,
}).strict();
export type CreateRuleInput = z.infer<typeof createRuleSchema>;

/** Patch body: partial, REQUIRED expected_version, project_id is not patchable (strict rejects it). */
export const updateRuleSchema = z.object({
  expected_version: z.number().int().min(1),
  service_id: uuidStr.nullish(),
  environment_ids: environmentIds.optional(),
  name: name.optional(),
  description: description.nullish(),
  enabled: z.boolean().optional(),
  condition_type: z.enum(RULE_CONDITION_TYPES).optional(),
  params: z.unknown().optional(),
  window_seconds: z.unknown().optional(),
  eval_interval_seconds: z.unknown().optional(),
  severity: z.enum(RULE_SEVERITIES).optional(),
  correlation_scope: z.enum(CORRELATION_SCOPES).optional(),
  cooldown_seconds: cooldown.optional(),
  actions: actionsSchema.optional(),
}).strict().refine((v) => Object.keys(v).some((k) => k !== 'expected_version'), 'nothing to update');
export type UpdateRuleInput = z.infer<typeof updateRuleSchema>;

export const testRuleSchema = z.object({ environment_id: uuidStr.optional() }).strict();
export type TestRuleInput = z.infer<typeof testRuleSchema>;
