import { RULE_LIMITS } from '@nexus/shared';
import { windowFor } from './error-count.js';
import type { EvalResult, EvaluableRule, Evaluator } from './types.js';

export const DEPLOYMENT_EVALUATION_UNAVAILABLE = 'deployment_evaluation_unavailable';

const stub = (reason: string): Evaluator => async (_tx, rule: EvaluableRule, environmentIds: string[], now: Date): Promise<EvalResult[]> => {
  const { start, end } = windowFor(now, rule.windowSeconds ?? RULE_LIMITS.dryRunLookbackSeconds);
  return environmentIds.map((environmentId) => ({ environmentId, wouldFire: false, observedValue: null, windowStart: start, windowEnd: end, sampleGroupIds: [], reason }));
};

/** Deployments arrive with task 3.12; the dry run cannot evaluate them yet. */
export const evaluateDeploymentFailed: Evaluator = stub(DEPLOYMENT_EVALUATION_UNAVAILABLE);
