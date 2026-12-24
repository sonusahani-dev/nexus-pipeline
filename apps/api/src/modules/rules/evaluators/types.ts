import type { TenantTx } from '@nexus/database';

/** The part of a rule an evaluator needs (already validated and stored). */
export interface EvaluableRule {
  organizationId: string;
  projectId: string;
  serviceId: string | null;
  conditionType: string;
  params: Record<string, unknown>;
  windowSeconds: number | null;
}

/** Outcome of evaluating one rule in one environment over one window. Pure data: evaluators never write. */
export interface EvalResult {
  environmentId: string;
  wouldFire: boolean;
  observedValue: number | null;
  windowStart: Date;
  windowEnd: Date;
  /** At most RULE_LIMITS.dryRunSampleMax ids. */
  sampleGroupIds: string[];
  /** Set when the evaluator did not (or could not) compute a value, e.g. `metric_threshold_disabled`. */
  reason?: string;
}

/**
 * An evaluator reads inside the caller's tenant transaction (the organization is `rule.organizationId`, ALWAYS also in the SQL
 * predicate) for the given environments, over the window ending at `now`. Reused by the dry run (3.8) and the scheduled
 * evaluator (3.16).
 */
export type Evaluator = (tx: TenantTx, rule: EvaluableRule, environmentIds: string[], now: Date) => Promise<EvalResult[]>;
