import { isUuid } from '@nexus/database';
import { PoisonError } from '../platform/index.js';

/** Pure helpers of the `rule-fast-path` consumer (plan A2.5): payload validation, dedup keys, severity filter. No I/O. */
export const FAST_PATH_KINDS = ['new_error_group', 'error_regression', 'deployment_failed'] as const;
export type FastPathKind = (typeof FAST_PATH_KINDS)[number];

interface Base { organizationId: string; subjectId: string; occurredAt: string }
export type FastPathPayload =
  | (Base & { kind: 'new_error_group' | 'error_regression' })
  /** Canonical shape produced by the deployments module (task 3.12). The three ids are HINTS: the consumer validates them against catalog tables under tenant RLS. */
  | (Base & { kind: 'deployment_failed'; projectId: string; environmentId: string; serviceId?: string });

const bad = (m: string) => new PoisonError(`rule-fast-path: ${m}`);

/** Strict structural validation; anything else is a PoisonError (retrying a malformed payload cannot help). Ids only, never business data. */
export function parseFastPathPayload(data: unknown): FastPathPayload {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('payload is not an object');
  const d = data as Record<string, unknown>;
  const kind = d.kind;
  if (typeof kind !== 'string' || !(FAST_PATH_KINDS as readonly string[]).includes(kind)) throw bad('unknown kind');
  if (!isUuid(d.organizationId)) throw bad('organizationId is not a uuid');
  if (!isUuid(d.subjectId)) throw bad('subjectId is not a uuid');
  if (typeof d.occurredAt !== 'string' || Number.isNaN(Date.parse(d.occurredAt))) throw bad('occurredAt is not a timestamp');
  const base: Base = { organizationId: d.organizationId, subjectId: d.subjectId, occurredAt: d.occurredAt };
  if (kind !== 'deployment_failed') return { ...base, kind: kind as 'new_error_group' | 'error_regression' };
  if (!isUuid(d.projectId)) throw bad('projectId is not a uuid');
  if (!isUuid(d.environmentId)) throw bad('environmentId is not a uuid');
  if (d.serviceId !== undefined && d.serviceId !== null && !isUuid(d.serviceId)) throw bad('serviceId is not a uuid');
  return { ...base, kind, projectId: d.projectId, environmentId: d.environmentId, ...(typeof d.serviceId === 'string' ? { serviceId: d.serviceId } : {}) };
}

/** Deterministic idempotency anchor (FD-1: every key carries the environment). `regressedAtMs` identifies the regression cycle. */
export function dedupKey(kind: FastPathKind, environmentId: string, subjectId: string, regressedAtMs?: number): string {
  switch (kind) {
    case 'new_error_group': return `${environmentId}:new_error_group:${subjectId}`;
    case 'error_regression':
      if (regressedAtMs === undefined) throw new Error('regression dedup key needs the regressed_at epoch ms');
      return `${environmentId}:regression:${subjectId}:${regressedAtMs}`;
    case 'deployment_failed': return `${environmentId}:deployment_failed:${subjectId}`;
  }
}

const SEVERITY_RANK: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 };

/** Event severity threshold of a `new_error_group` rule (`params.min_severity`). Absent or unknown threshold means no filter. */
export function minSeverityRank(params: unknown): number | null {
  const v = params && typeof params === 'object' ? (params as { min_severity?: unknown }).min_severity : undefined;
  return typeof v === 'string' && v in SEVERITY_RANK ? SEVERITY_RANK[v]! : null;
}
export const severityRank = (s: string): number => SEVERITY_RANK[s] ?? -1;
