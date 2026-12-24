import { and, desc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { RULE_LIMITS, severitiesAtLeast, type EventSeverity } from '@nexus/shared';
import { applyEvaluatorTimeout } from './sql.js';
import { windowFor } from './error-count.js';
import type { EvalResult, EvaluableRule } from './types.js';

/**
 * Dry-run evaluators for the fast-path types: they list the groups that WOULD have fired a rule in the lookback window
 * (new_error_group: groups first seen in the window; error_regression: groups regressed in the window). The real firing is event driven
 * (fast-path handler); this is only the "what would match" preview. Read-only; bounded by the sample cap.
 */
async function recentGroups(tx: TenantTx, rule: EvaluableRule, environmentIds: string[], now: Date, kind: 'new' | 'regression'): Promise<EvalResult[]> {
  if (environmentIds.length === 0) return [];
  const { start, end } = windowFor(now, RULE_LIMITS.dryRunLookbackSeconds);
  const g = schema.errorGroups;
  const at = kind === 'new' ? g.firstSeenAt : g.regressedAt;
  const base = (): SQL[] => {
    const f: SQL[] = [eq(g.organizationId, rule.organizationId), eq(g.projectId, rule.projectId), gte(at, start), lt(at, end)];
    if (kind === 'regression') f.push(eq(g.regressed, true));
    if (rule.serviceId) f.push(eq(g.serviceId, rule.serviceId));
    if (kind === 'new' && typeof rule.params.min_severity === 'string') {
      const sev = severitiesAtLeast(rule.params.min_severity as EventSeverity);
      f.push(sql`exists (select 1 from error_events ev where ev.organization_id = ${g.organizationId} and ev.group_id = ${g.id} and ev.occurred_at >= ${start} and ev.occurred_at < ${end} and ev.severity in (${sql.join(sev.map((s) => sql`${s}`), sql`, `)}))`);
    }
    return f;
  };
  await applyEvaluatorTimeout(tx);
  const counts = await tx.select({ environmentId: g.environmentId, n: sql<number>`count(*)::int` }).from(g).where(and(...base(), inArray(g.environmentId, environmentIds))).groupBy(g.environmentId);
  const byEnv = new Map(counts.map((c) => [c.environmentId, c.n]));
  const out: EvalResult[] = [];
  for (const envId of environmentIds) {
    const n = byEnv.get(envId) ?? 0;
    const sample = n > 0 ? (await tx.select({ id: g.id }).from(g).where(and(...base(), eq(g.environmentId, envId))).orderBy(desc(at), desc(g.id)).limit(RULE_LIMITS.dryRunSampleMax)).map((r) => r.id) : [];
    out.push({ environmentId: envId, wouldFire: n > 0, observedValue: n, windowStart: start, windowEnd: end, sampleGroupIds: sample });
  }
  return out;
}

export const evaluateNewErrorGroup = (tx: TenantTx, rule: EvaluableRule, envs: string[], now: Date): Promise<EvalResult[]> => recentGroups(tx, rule, envs, now, 'new');
export const evaluateErrorRegression = (tx: TenantTx, rule: EvaluableRule, envs: string[], now: Date): Promise<EvalResult[]> => recentGroups(tx, rule, envs, now, 'regression');
