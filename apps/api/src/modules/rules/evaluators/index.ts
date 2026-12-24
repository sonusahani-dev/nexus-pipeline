import { evaluateDeploymentFailed } from './disabled.js';
import { evaluateMetricThreshold } from './metric.js';
import { evaluateErrorCount } from './error-count.js';
import { evaluateErrorRegression, evaluateNewErrorGroup } from './groups.js';
import type { Evaluator } from './types.js';

/** Evaluator registry by condition type (reused by the scheduled evaluator, task 3.16). */
export const EVALUATORS: Readonly<Record<string, Evaluator>> = {
  error_count_threshold: evaluateErrorCount,
  new_error_group: evaluateNewErrorGroup,
  error_regression: evaluateErrorRegression,
  metric_threshold: evaluateMetricThreshold,
  deployment_failed: evaluateDeploymentFailed,
};

export * from './types.js';
export { thresholdReached, windowFor, evaluateErrorCount } from './error-count.js';
export { evaluateNewErrorGroup, evaluateErrorRegression } from './groups.js';
export { DEPLOYMENT_EVALUATION_UNAVAILABLE } from './disabled.js';
export { evaluateMetricThreshold, compareMetric, METRIC_NO_DATA, METRIC_INSUFFICIENT_POINTS } from './metric.js';
