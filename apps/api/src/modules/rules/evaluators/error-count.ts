import { and, desc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { RULE_LIMITS, severitiesAtLeast, type EventSeverity } from '@nexus/shared';
import { applyEvaluatorTimeout } from './sql.js';
import type { EvalResult, EvaluableRule } from './types.js';

/** The firing predicate: the threshold is reached (inclusive). N-1 events do not fire, N do. */
export const thresholdReached = (count: number, threshold: number): boolean => count >= threshold;

/** Window `[now - windowSeconds, now)` (start inclusive, end exclusive), matching plan A2.5. */
export const windowFor = (now: Date, windowSeconds: number): { start: Date; end: Date } => ({ start: new Date(now.getTime() - windowSeconds * 1000), end: now });

/**
 * error_count_threshold: counts error_events per environment in the window, filtered by the optional service, group, min_severity and
 * handled parameters. Uses the (organization_id, project_id, service_id, occurred_at) and (organization_id, group_id, occurred_at)
 * indexes and ALWAYS carries organization_id, project_id and the occurred_at bounds (partition pruning). Environments without events report 0.
 */
export async function evaluateErrorCount(tx: TenantTx, rule: EvaluableRule, environmentIds: string[], now: Date): Promise<EvalResult[]> {
  const { start, end } = windowFor(now, rule.windowSeconds ?? 0);
  const threshold = Number(rule.params.threshold);
  const e = schema.errorEvents;
  const filters = (): SQL[] => {
    const f: SQL[] = [eq(e.organizationId, rule.organizationId), eq(e.projectId, rule.projectId), gte(e.occurredAt, start), lt(e.occurredAt, end)];
    if (rule.serviceId) f.push(eq(e.serviceId, rule.serviceId));
    if (typeof rule.params.group_id === 'string') f.push(eq(e.groupId, rule.params.group_id));
    if (typeof rule.params.min_severity === 'string') f.push(inArray(e.severity, severitiesAtLeast(rule.params.min_severity as EventSeverity)));
    if (typeof rule.params.handled === 'boolean') f.push(eq(e.handled, rule.params.handled));
    return f;
  };
  if (environmentIds.length === 0) return [];
  await applyEvaluatorTimeout(tx);
  const counts = await tx.select({ environmentId: e.environmentId, n: sql<number>`count(*)::int` }).from(e).where(and(...filters(), inArray(e.environmentId, environmentIds))).groupBy(e.environmentId);
  const byEnv = new Map(counts.map((c) => [c.environmentId, c.n]));
  const out: EvalResult[] = [];
  for (const envId of environmentIds) {
    const n = byEnv.get(envId) ?? 0;
    let sample: string[] = [];
    if (n > 0) {
      const g = await tx.select({ groupId: e.groupId }).from(e).where(and(...filters(), eq(e.environmentId, envId))).groupBy(e.groupId).orderBy(desc(sql`count(*)`), e.groupId).limit(RULE_LIMITS.dryRunSampleMax);
      sample = g.map((r) => r.groupId);
    }
    out.push({ environmentId: envId, wouldFire: thresholdReached(n, threshold), observedValue: n, windowStart: start, windowEnd: end, sampleGroupIds: sample });
  }
  return out;
}
