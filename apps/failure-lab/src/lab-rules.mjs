// The lab rule set (plan B4.5): proposals tuned for the lab organization, NOT product defaults. Parameters are checked against the REAL shared validators
// (validateRuleParams / validateSchedule from @nexus/shared) in the tests, so they cannot drift from the product contract. The runner milestone binds them to the
// rules API (docs/PHASE3-API-CONTRACT-CHANGES.md); this file deliberately contains no HTTP shape.
import { createHash } from 'node:crypto';

export const LAB_RULES = Object.freeze([
  { id: 'R1', name: 'lab-error-count', condition_type: 'error_count_threshold', params: { threshold: 20, min_severity: 'error' }, window_seconds: 300, eval_interval_seconds: 30, severity: 'high' },
  { id: 'R2', name: 'lab-pool-utilization', condition_type: 'metric_threshold', params: { series_name: 'db.pool.utilization', aggregation: 'avg', operator: 'gte', threshold: 0.9, min_points: 3 }, window_seconds: 120, eval_interval_seconds: 30, severity: 'high' },
  { id: 'R3', name: 'lab-upstream-p95', condition_type: 'metric_threshold', params: { series_name: 'http.client.duration_p95_ms', aggregation: 'avg', operator: 'gte', threshold: 1500, min_points: 3 }, window_seconds: 120, eval_interval_seconds: 30, severity: 'medium' },
  { id: 'R4', name: 'lab-deployment-failed', condition_type: 'deployment_failed', params: {}, window_seconds: null, eval_interval_seconds: null, severity: 'critical' },
  { id: 'R5', name: 'lab-new-error-group', condition_type: 'new_error_group', params: { min_severity: 'error' }, window_seconds: null, eval_interval_seconds: null, severity: 'medium' },
  { id: 'R6', name: 'lab-queue-age', condition_type: 'metric_threshold', params: { series_name: 'queue.oldest_job_age_s', aggregation: 'max', operator: 'gte', threshold: 120, min_points: 3 }, window_seconds: 120, eval_interval_seconds: 30, severity: 'high' },
].map((r) => Object.freeze({ ...r, correlation_scope: 'service', cooldown_seconds: 300 })));

export const LAB_RULE_IDS = LAB_RULES.map((r) => r.id);

/** Stable hash of the rule set, recorded in every dataset's scenario.json so a result is tied to the rules it was produced with. */
export const labRuleSetHash = () => createHash('sha256').update(JSON.stringify(LAB_RULES)).digest('hex');
