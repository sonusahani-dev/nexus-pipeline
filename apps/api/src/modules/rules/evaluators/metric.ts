import { MetricsReader, type ReaderAggregation } from '../../metrics/index.js';
import { windowFor } from './error-count.js';
import { applyEvaluatorTimeout } from './sql.js';
import type { EvalResult, EvaluableRule, Evaluator } from './types.js';

/** Result reasons of metric_threshold when no verdict can be given. A reason means "unknown", never "ok": schedulers leave rule state untouched. */
export const METRIC_NO_DATA = 'metric_no_data';
export const METRIC_INSUFFICIENT_POINTS = 'metric_insufficient_points';

/** MetricsReader is stateless (it runs inside the caller's tenant transaction), so one shared instance serves every evaluation. */
const reader = new MetricsReader();

/** Operator comparison; equality is exact (gte/lte hold at the threshold, gt/lt do not). */
export function compareMetric(operator: string, value: number, threshold: number): boolean {
  switch (operator) {
    case 'gt': return value > threshold;
    case 'gte': return value >= threshold;
    case 'lt': return value < threshold;
    case 'lte': return value <= threshold;
    default: return false;
  }
}

/**
 * metric_threshold (plan section 6): the window aggregate of every series with that name in the rule's project and the environment (optionally one
 * service) over `[now - window, now)` is compared to the threshold. Fewer than `min_points` raw points, or no points at all, give NO verdict
 * (`wouldFire false` with a reason): absence of data is never zero and never a firing.
 */
export const evaluateMetricThreshold: Evaluator = async (tx, rule: EvaluableRule, environmentIds: string[], now: Date): Promise<EvalResult[]> => {
  const { start, end } = windowFor(now, rule.windowSeconds ?? 0);
  const p = rule.params;
  const minPoints = Number(p.min_points ?? 1);
  if (environmentIds.length === 0) return [];
  await applyEvaluatorTimeout(tx);
  const out: EvalResult[] = [];
  for (const environmentId of environmentIds) {
    const agg = await reader.aggregate(tx, {
      projectId: rule.projectId, environmentId, seriesName: String(p.series_name), aggregation: p.aggregation as ReaderAggregation,
      window: { from: start, to: end }, ...(rule.serviceId ? { serviceId: rule.serviceId } : {}),
    });
    const base = { environmentId, windowStart: start, windowEnd: end, sampleGroupIds: [] as string[] };
    if (!agg) out.push({ ...base, wouldFire: false, observedValue: null, reason: METRIC_NO_DATA });
    else if (agg.points < minPoints) out.push({ ...base, wouldFire: false, observedValue: agg.value, reason: METRIC_INSUFFICIENT_POINTS });
    else out.push({ ...base, wouldFire: compareMetric(String(p.operator), agg.value, Number(p.threshold)), observedValue: agg.value });
  }
  return out;
};
