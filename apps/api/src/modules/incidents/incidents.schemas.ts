import { z } from 'zod';
import { isUuid } from '@nexus/database';
import { INCIDENT_STATUSES, RESOLUTION_TYPES, SEVERITIES } from '@nexus/shared';

/** Strict request bodies (unknown fields, including any tenant field, are rejected). */
const uuid = z.string().refine(isUuid, 'must be a UUID');
const expectedVersion = z.number().int().min(1).max(2_147_483_647);
const severity = z.enum(SEVERITIES);

export const createIncidentSchema = z.strictObject({
  project_id: uuid,
  environment_id: uuid,
  service_id: uuid.optional(),
  title: z.string().trim().min(1).max(200),
  severity,
  summary: z.string().max(4000).optional(),
});

export const patchIncidentSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().max(4000).nullable().optional(),
  severity: severity.optional(),
  expected_version: expectedVersion,
}).refine((v) => v.title !== undefined || v.summary !== undefined || v.severity !== undefined, 'nothing to update');

export const transitionSchema = z.strictObject({
  to: z.enum(INCIDENT_STATUSES),
  resolution_type: z.enum(RESOLUTION_TYPES).optional(),
  resolution_note: z.string().max(4000).optional(),
  postmortem: z.string().max(20000).optional(),
  expected_version: expectedVersion,
});

export const assigneeSchema = z.strictObject({ user_id: uuid.nullable(), expected_version: expectedVersion });

export const suppressSchema = z.strictObject({
  until: z.string().min(1).max(40),
  reason: z.string().trim().min(1).max(500),
  expected_version: expectedVersion.optional(),
});

export const unsuppressSchema = z.strictObject({ expected_version: expectedVersion.optional() });

export const commentSchema = z.strictObject({ body: z.string().trim().min(1).max(10000) });
