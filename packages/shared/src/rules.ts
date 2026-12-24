// Rule definitions shared by the API (validation) and the dashboard (form logic). Plan A2.2 / A2.3 / FD-1. Hand-written validators (no
// schema library) so the browser bundle stays free of dependencies and both sides produce the SAME per-field error list.

export const RULE_CONDITION_TYPES = ['error_count_threshold', 'new_error_group', 'error_regression', 'metric_threshold', 'deployment_failed'] as const;
export type RuleConditionType = (typeof RULE_CONDITION_TYPES)[number];
/** Evaluated by the fast path: window_seconds and eval_interval_seconds must be null. */
export const FAST_PATH_CONDITION_TYPES: readonly RuleConditionType[] = ['new_error_group', 'error_regression', 'deployment_failed'];
/** Evaluated on a schedule: window_seconds and eval_interval_seconds are required. */
export const SCHEDULED_CONDITION_TYPES: readonly RuleConditionType[] = ['error_count_threshold', 'metric_threshold'];
export const isFastPathType = (t: string): boolean => (FAST_PATH_CONDITION_TYPES as readonly string[]).includes(t);

export const RULE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type RuleSeverity = (typeof RULE_SEVERITIES)[number];
export const CORRELATION_SCOPES = ['rule', 'service', 'project'] as const;
export type RuleCorrelationScope = (typeof CORRELATION_SCOPES)[number];
/** Event severities in ascending order (min_severity keeps this severity and everything above it). */
export const EVENT_SEVERITIES = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
export type EventSeverity = (typeof EVENT_SEVERITIES)[number];
export const severitiesAtLeast = (min: EventSeverity): EventSeverity[] => EVENT_SEVERITIES.slice(EVENT_SEVERITIES.indexOf(min)) as EventSeverity[];

export const METRIC_AGGREGATIONS = ['avg', 'max', 'min', 'sum'] as const;
export const METRIC_OPERATORS = ['gt', 'gte', 'lt', 'lte'] as const;

export const RULE_LIMITS = {
  maxLiveRulesPerProject: 100,
  maxChannelIds: 20,
  maxEnvironmentIds: 50,
  nameMax: 120,
  descriptionMax: 1000,
  windowMin: 30,
  windowMax: 86_400,
  evalIntervalMin: 30,
  evalIntervalMax: 86_400,
  cooldownMin: 30,
  cooldownMax: 86_400,
  thresholdMax: 100_000,
  metricMinPointsMax: 1000,
  seriesNameMax: 200,
  listDefault: 25,
  listMax: 100,
  /** Dry run: how far back fast-path types look for matching groups. */
  dryRunLookbackSeconds: 3600,
  dryRunSampleMax: 20,
  dryRunPerMinutePerOrg: 10,
} as const;

export const CURRENT_PARAMS_VERSION = 1;

export interface FieldError { path: string; message: string }
export type ParamsResult = { ok: true; params: Record<string, unknown> } | { ok: false; errors: FieldError[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Rejects keys that are not in `allowed` (strict params: nothing unvalidated is ever stored). */
function unknownKeys(p: Record<string, unknown>, allowed: string[], errors: FieldError[]): void {
  for (const k of Object.keys(p)) if (!allowed.includes(k)) errors.push({ path: `params.${k}`, message: 'unknown parameter' });
}

/**
 * Validates `params` for (conditionType, paramsVersion). Returns the normalised object that is stored, or per-field errors
 * (`path` is `params.<field>`). Pure: no I/O. The group_id ownership check (must belong to the rule's project) is done by the API.
 */
export function validateRuleParams(conditionType: string, params: unknown, paramsVersion: number = CURRENT_PARAMS_VERSION): ParamsResult {
  const errors: FieldError[] = [];
  if (paramsVersion !== CURRENT_PARAMS_VERSION) return { ok: false, errors: [{ path: 'params_version', message: `unsupported params version ${paramsVersion}` }] };
  if (!isObj(params)) return { ok: false, errors: [{ path: 'params', message: 'params must be an object' }] };
  const out: Record<string, unknown> = {};
  const minSeverity = (): void => {
    if (params.min_severity === undefined) return;
    if (typeof params.min_severity !== 'string' || !(EVENT_SEVERITIES as readonly string[]).includes(params.min_severity)) errors.push({ path: 'params.min_severity', message: `must be one of ${EVENT_SEVERITIES.join(', ')}` });
    else out.min_severity = params.min_severity;
  };
  switch (conditionType) {
    case 'error_count_threshold': {
      unknownKeys(params, ['threshold', 'group_id', 'min_severity', 'handled'], errors);
      if (!isInt(params.threshold) || params.threshold < 1 || params.threshold > RULE_LIMITS.thresholdMax) errors.push({ path: 'params.threshold', message: `threshold must be an integer between 1 and ${RULE_LIMITS.thresholdMax}` });
      else out.threshold = params.threshold;
      if (params.group_id !== undefined) {
        if (typeof params.group_id !== 'string' || !UUID_RE.test(params.group_id)) errors.push({ path: 'params.group_id', message: 'group_id must be a UUID' });
        else out.group_id = params.group_id.toLowerCase();
      }
      minSeverity();
      if (params.handled !== undefined) {
        if (typeof params.handled !== 'boolean') errors.push({ path: 'params.handled', message: 'handled must be true or false' });
        else out.handled = params.handled;
      }
      break;
    }
    case 'new_error_group':
      unknownKeys(params, ['min_severity'], errors);
      minSeverity();
      break;
    case 'error_regression':
    case 'deployment_failed':
      unknownKeys(params, [], errors);
      break;
    case 'metric_threshold': {
      unknownKeys(params, ['series_name', 'aggregation', 'operator', 'threshold', 'min_points'], errors);
      if (typeof params.series_name !== 'string' || params.series_name.length < 1 || params.series_name.length > RULE_LIMITS.seriesNameMax) errors.push({ path: 'params.series_name', message: `series_name must be 1 to ${RULE_LIMITS.seriesNameMax} characters` });
      else out.series_name = params.series_name;
      if (typeof params.aggregation !== 'string' || !(METRIC_AGGREGATIONS as readonly string[]).includes(params.aggregation)) errors.push({ path: 'params.aggregation', message: `must be one of ${METRIC_AGGREGATIONS.join(', ')}` });
      else out.aggregation = params.aggregation;
      if (typeof params.operator !== 'string' || !(METRIC_OPERATORS as readonly string[]).includes(params.operator)) errors.push({ path: 'params.operator', message: `must be one of ${METRIC_OPERATORS.join(', ')}` });
      else out.operator = params.operator;
      if (typeof params.threshold !== 'number' || !Number.isFinite(params.threshold)) errors.push({ path: 'params.threshold', message: 'threshold must be a finite number' });
      else out.threshold = params.threshold;
      if (!isInt(params.min_points) || params.min_points < 1 || params.min_points > RULE_LIMITS.metricMinPointsMax) errors.push({ path: 'params.min_points', message: `min_points must be an integer between 1 and ${RULE_LIMITS.metricMinPointsMax}` });
      else out.min_points = params.min_points;
      break;
    }
    default:
      return { ok: false, errors: [{ path: 'condition_type', message: 'unknown condition type' }] };
  }
  return errors.length ? { ok: false, errors } : { ok: true, params: out };
}

/** window_seconds / eval_interval_seconds rules per condition type (mirrors the rules_schedule_chk CHECK). */
export function validateSchedule(conditionType: string, windowSeconds: unknown, evalIntervalSeconds: unknown): FieldError[] {
  const errors: FieldError[] = [];
  if (isFastPathType(conditionType)) {
    if (windowSeconds != null) errors.push({ path: 'window_seconds', message: 'must be absent for this condition type' });
    if (evalIntervalSeconds != null) errors.push({ path: 'eval_interval_seconds', message: 'must be absent for this condition type' });
    return errors;
  }
  if (!isInt(windowSeconds) || windowSeconds < RULE_LIMITS.windowMin || windowSeconds > RULE_LIMITS.windowMax) errors.push({ path: 'window_seconds', message: `window_seconds is required: an integer between ${RULE_LIMITS.windowMin} and ${RULE_LIMITS.windowMax}` });
  if (!isInt(evalIntervalSeconds) || evalIntervalSeconds < RULE_LIMITS.evalIntervalMin || evalIntervalSeconds > RULE_LIMITS.evalIntervalMax) errors.push({ path: 'eval_interval_seconds', message: `eval_interval_seconds is required: an integer between ${RULE_LIMITS.evalIntervalMin} and ${RULE_LIMITS.evalIntervalMax}` });
  return errors;
}

/** Short human summary of a rule condition, used by the list page. */
export function conditionSummary(conditionType: string, params: Record<string, unknown>, windowSeconds: number | null): string {
  const win = windowSeconds ? ` in ${windowSeconds >= 3600 && windowSeconds % 3600 === 0 ? `${windowSeconds / 3600}h` : windowSeconds >= 60 && windowSeconds % 60 === 0 ? `${windowSeconds / 60}m` : `${windowSeconds}s`}` : '';
  switch (conditionType) {
    case 'error_count_threshold': return `${String(params.threshold)}+ errors${win}`;
    case 'new_error_group': return 'New error group';
    case 'error_regression': return 'Error regression';
    case 'deployment_failed': return 'Deployment failed';
    case 'metric_threshold': return `${String(params.aggregation)}(${String(params.series_name)}) ${String(params.operator)} ${String(params.threshold)}${win}`;
    default: return conditionType;
  }
}
