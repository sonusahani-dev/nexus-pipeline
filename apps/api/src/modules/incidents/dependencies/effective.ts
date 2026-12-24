import { sql, type SQL } from 'drizzle-orm';
import { serviceDependencies, type TenantTx } from '@nexus/database';
import { MIN_OBSERVATIONS, OBSERVATION_TTL_DAYS } from './constants.js';

const d = serviceDependencies;

/** SQL form of the effective-edge predicate (plan A4.2): active AND (declared OR (>= 3 observations AND last observation within 7 days)). */
export const effectiveSql = (): SQL =>
  sql`(${d.status} = 'active' AND (${d.declared} OR (${d.observedCount} >= ${MIN_OBSERVATIONS} AND ${d.observedLastAt} > now() - make_interval(days => ${OBSERVATION_TTL_DAYS}))))`;

export interface EdgeFacts { status: string; declared: boolean; observedCount: number; observedLastAt: Date | null }

/** TypeScript twin of effectiveSql (unit-tested for boundaries; the SQL form is what the API and the reader use). */
export function isEffective(e: EdgeFacts, now: Date = new Date()): boolean {
  if (e.status !== 'active') return false;
  if (e.declared) return true; // a declared edge is never subject to the 7-day expiry
  return e.observedCount >= MIN_OBSERVATIONS && e.observedLastAt !== null && e.observedLastAt.getTime() > now.getTime() - OBSERVATION_TTL_DAYS * 86_400_000;
}

export interface EffectiveDependency {
  id: string;
  sourceServiceId: string;
  targetServiceId: string;
  /** false = co-occurrence only: no direction is known and none may be assumed. */
  directed: boolean;
  declared: boolean;
  observedVia: string | null;
}

/**
 * Public reader for correlation (task 3.11): the effective edges of one project. The tenant comes from `tx` (its RLS context); the topology is
 * environment-independent, so `environmentId` is accepted for forward compatibility and does not change the result. Deterministic order.
 */
export async function effectiveDependencies(tx: TenantTx, projectId: string, _environmentId?: string): Promise<EffectiveDependency[]> {
  const rows = await tx.select({ id: d.id, sourceServiceId: d.sourceServiceId, targetServiceId: d.targetServiceId, directed: d.directed, declared: d.declared, observedVia: d.observedVia })
    .from(d)
    .where(sql`${d.projectId} = ${projectId} AND ${effectiveSql()}`)
    .orderBy(d.sourceServiceId, d.targetServiceId, d.directed)
    .limit(5000);
  return rows;
}
