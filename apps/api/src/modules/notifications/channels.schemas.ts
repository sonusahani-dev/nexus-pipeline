import { z } from 'zod';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'must be a UUID').transform((s) => s.toLowerCase());
const name = z.string().trim().min(1).max(80).refine((s) => !/[\u0000-\u001f\u007f\u2028\u2029]/.test(s), 'must not contain control characters');
const severity = z.enum(['critical', 'high', 'medium', 'low']);
export const EVENT_KINDS = ['created', 'reopened', 'severity_raised', 'resolved'] as const;
const eventKinds = z.array(z.enum(EVENT_KINDS)).min(1).max(4).transform((a) => [...new Set(a)]);
const recipients = z.array(uuid).min(1).max(10).transform((a) => [...new Set(a)]);
const url = z.string().min(1).max(2048);

/** Strict bodies: unknown fields (organization_id, config, secret, key_id, ...) are rejected with 400 validation_failed. */
export const createChannelSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('webhook'), name, url, project_id: uuid.nullable().optional(), min_severity: severity.optional(), event_kinds: eventKinds.optional() }).strict(),
  z.object({ type: z.literal('email'), name, recipient_user_ids: recipients, project_id: uuid.nullable().optional(), min_severity: severity.optional(), event_kinds: eventKinds.optional() }).strict(),
]);
export type CreateChannelBody = z.infer<typeof createChannelSchema>;

export const updateChannelSchema = z.object({
  name: name.optional(),
  url: url.optional(),
  recipient_user_ids: recipients.optional(),
  project_id: uuid.nullable().optional(),
  min_severity: severity.optional(),
  event_kinds: eventKinds.optional(),
  enabled: z.boolean().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, 'at least one field is required');
export type UpdateChannelBody = z.infer<typeof updateChannelSchema>;

export const setRuleChannelsSchema = z.object({ channel_ids: z.array(uuid).max(10).transform((a) => [...new Set(a)]) }).strict();
export const emptyBodySchema = z.object({}).strict();
