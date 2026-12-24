// Pure rule-form logic (no React, no Next): value model, request building, client-side validation (the SAME shared validators the API runs)
// and server error mapping. Unit-tested in test/rules-form.test.ts. The API stays the authority; this only gives early, per-field feedback.
import {
  CORRELATION_SCOPES, EVENT_SEVERITIES, METRIC_AGGREGATIONS, METRIC_OPERATORS, RULE_CONDITION_TYPES, RULE_LIMITS, RULE_SEVERITIES,
  conditionSummary, isFastPathType, validateRuleParams, validateSchedule, type FieldError,
} from '../../../../../../packages/shared/src/rules';

export { CORRELATION_SCOPES, EVENT_SEVERITIES, METRIC_AGGREGATIONS, METRIC_OPERATORS, RULE_CONDITION_TYPES, RULE_SEVERITIES, conditionSummary, isFastPathType };
export type { FieldError };

export const CONDITION_LABELS: Record<string, string> = {
  error_count_threshold: 'Error count threshold',
  new_error_group: 'New error group',
  error_regression: 'Error regression',
  metric_threshold: 'Metric threshold (evaluation not enabled yet)',
  deployment_failed: 'Deployment failed',
};

/** Every input is kept as a string, exactly as typed; conversion happens in buildParams / buildRequest. */
export interface RuleFormValues {
  projectId: string;
  name: string;
  description: string;
  enabled: boolean;
  conditionType: string;
  /** Empty = all environments of the project (FD-1 default). */
  environmentIds: string[];
  severity: string;
  correlationScope: string;
  cooldownSeconds: string;
  windowSeconds: string;
  evalIntervalSeconds: string;
  openIncident: boolean;
  /** Notification channels (task 3.13): ids of existing channels; optional so older callers keep working. */
  channelIds?: string[];
  // error_count_threshold
  threshold: string;
  groupId: string;
  minSeverity: string;
  handled: '' | 'true' | 'false';
  // metric_threshold
  seriesName: string;
  aggregation: string;
  operator: string;
  metricThreshold: string;
  minPoints: string;
}

export const emptyForm = (projectId = ''): RuleFormValues => ({
  projectId, name: '', description: '', enabled: true, conditionType: 'error_count_threshold', environmentIds: [], severity: 'high', correlationScope: 'service',
  cooldownSeconds: '300', windowSeconds: '300', evalIntervalSeconds: '60', openIncident: true,
  threshold: '10', groupId: '', minSeverity: '', handled: '', seriesName: '', aggregation: 'avg', operator: 'gt', metricThreshold: '', minPoints: '1',
});

/** The rule as returned by the API (snake_case). */
export interface RuleDto {
  id: string; project_id: string; service_id: string | null; name: string; description: string | null; enabled: boolean; condition_type: string;
  params: Record<string, unknown>; window_seconds: number | null; eval_interval_seconds: number | null; severity: string; correlation_scope: string;
  cooldown_seconds: number; actions: { open_incident: boolean; notify?: { channel_ids: string[] } }; version: number; environment_ids: string[];
  created_at?: string; updated_at?: string; state?: string; last_fired_at?: string | null;
}

export function formFromRule(r: RuleDto): RuleFormValues {
  const p = r.params;
  const s = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
  return {
    projectId: r.project_id, name: r.name, description: r.description ?? '', enabled: r.enabled, conditionType: r.condition_type, environmentIds: [...r.environment_ids],
    severity: r.severity, correlationScope: r.correlation_scope, cooldownSeconds: String(r.cooldown_seconds), windowSeconds: s(r.window_seconds), evalIntervalSeconds: s(r.eval_interval_seconds),
    openIncident: r.actions.open_incident === true,
    channelIds: [...(r.actions.notify?.channel_ids ?? [])],
    threshold: r.condition_type === 'error_count_threshold' ? s(p.threshold) : '10', groupId: s(p.group_id), minSeverity: s(p.min_severity),
    handled: p.handled === true ? 'true' : p.handled === false ? 'false' : '',
    seriesName: s(p.series_name), aggregation: s(p.aggregation) || 'avg', operator: s(p.operator) || 'gt', metricThreshold: r.condition_type === 'metric_threshold' ? s(p.threshold) : '', minPoints: s(p.min_points) || '1',
  };
}

/** Strict number parsing: '' and 'abc' stay NaN-like (undefined) so the shared validators report the field instead of silently coercing. */
const num = (v: string): number | undefined => {
  const t = v.trim();
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : (Number.NaN as number);
};

/** Builds the `params` object for the selected condition type from the typed sub-form. Empty optional fields are omitted. */
export function buildParams(v: RuleFormValues): Record<string, unknown> {
  switch (v.conditionType) {
    case 'error_count_threshold': {
      const p: Record<string, unknown> = { threshold: num(v.threshold) };
      if (v.groupId.trim()) p.group_id = v.groupId.trim();
      if (v.minSeverity) p.min_severity = v.minSeverity;
      if (v.handled) p.handled = v.handled === 'true';
      return p;
    }
    case 'new_error_group': return v.minSeverity ? { min_severity: v.minSeverity } : {};
    case 'metric_threshold': return { series_name: v.seriesName, aggregation: v.aggregation, operator: v.operator, threshold: num(v.metricThreshold), min_points: num(v.minPoints) };
    default: return {};
  }
}

export interface CreateRequest {
  project_id: string; environment_ids: string[]; name: string; description: string | null; enabled: boolean; condition_type: string; params: Record<string, unknown>;
  window_seconds?: number; eval_interval_seconds?: number; severity: string; correlation_scope: string; cooldown_seconds: number | undefined;
  actions: { open_incident: boolean; notify?: { channel_ids: string[] } };
}

/** Request body for POST /rules. Scheduled types carry window and interval; fast-path types never do. */
export function buildCreateRequest(v: RuleFormValues): CreateRequest {
  const scheduled = !isFastPathType(v.conditionType);
  return {
    project_id: v.projectId, environment_ids: v.environmentIds, name: v.name.trim(), description: v.description.trim() ? v.description : null, enabled: v.enabled,
    condition_type: v.conditionType, params: buildParams(v),
    ...(scheduled ? { window_seconds: num(v.windowSeconds) as number, eval_interval_seconds: num(v.evalIntervalSeconds) as number } : {}),
    severity: v.severity, correlation_scope: v.correlationScope, cooldown_seconds: num(v.cooldownSeconds), actions: { open_incident: v.openIncident, ...(v.channelIds?.length ? { notify: { channel_ids: v.channelIds } } : {}) },
  };
}

/** Request body for PATCH /rules/:id: everything editable except project and condition type (immutable), plus the REQUIRED expected_version. */
export function buildUpdateRequest(v: RuleFormValues, expectedVersion: number): Record<string, unknown> {
  const c = buildCreateRequest(v);
  const { project_id: _p, condition_type: _c, ...rest } = c;
  return { expected_version: expectedVersion, ...rest };
}

/** Client-side validation with the shared validators: same paths as the API's `invalid_params` errors (`params.threshold`, `window_seconds`, ...). */
export function validateForm(v: RuleFormValues): FieldError[] {
  const errors: FieldError[] = [];
  if (!v.projectId) errors.push({ path: 'project_id', message: 'Choose a project.' });
  const name = v.name.trim();
  if (name.length < 1 || name.length > RULE_LIMITS.nameMax) errors.push({ path: 'name', message: `Name must be 1 to ${RULE_LIMITS.nameMax} characters.` });
  if (v.description.length > RULE_LIMITS.descriptionMax) errors.push({ path: 'description', message: `Description must be at most ${RULE_LIMITS.descriptionMax} characters.` });
  const p = validateRuleParams(v.conditionType, buildParams(v));
  if (!p.ok) errors.push(...p.errors);
  errors.push(...validateSchedule(v.conditionType, isFastPathType(v.conditionType) ? undefined : num(v.windowSeconds), isFastPathType(v.conditionType) ? undefined : num(v.evalIntervalSeconds)));
  const cd = num(v.cooldownSeconds);
  if (cd === undefined || !Number.isInteger(cd) || cd < RULE_LIMITS.cooldownMin || cd > RULE_LIMITS.cooldownMax) errors.push({ path: 'cooldown_seconds', message: `Cooldown must be a whole number between ${RULE_LIMITS.cooldownMin} and ${RULE_LIMITS.cooldownMax} seconds.` });
  if (!v.openIncident && !v.channelIds?.length) errors.push({ path: 'actions', message: 'Choose at least one action (open an incident or notify a channel).' });
  return errors;
}

/** path -> first message, for rendering next to the field. */
export function errorsByField(errors: ReadonlyArray<FieldError> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of errors ?? []) if (!(e.path in out)) out[e.path] = e.message;
  return out;
}

/** Maps a problem+json response (`invalid_params`, `validation_failed`, `unknown_channel` carry errors[]) to per-field messages plus a general one. */
export function describeRuleError(status: number, code: string | undefined, message: string, errors?: FieldError[]): { message: string; fields: Record<string, string> } {
  if (status === 409 && code === 'version_conflict') return { message: 'This rule was changed by someone else. Reload the page and apply your changes again.', fields: {} };
  if (status === 409 && code === 'name_taken') return { message: 'A rule with this name already exists in the project.', fields: { name: 'Name already used in this project.' } };
  if (status === 409 && code === 'rule_limit_reached') return { message: `A project can have at most ${RULE_LIMITS.maxLiveRulesPerProject} rules.`, fields: {} };
  if (status === 429) return { message: 'Too many tests. Try again in a minute.', fields: {} };
  if (status === 403) return { message: 'You do not have permission to change rules.', fields: {} };
  if (status === 404) return { message: 'The project, environment or rule was not found.', fields: {} };
  const fields = errorsByField(errors);
  return { message: Object.keys(fields).length ? 'Fix the highlighted fields.' : message, fields };
}

export const ENVIRONMENT_SUMMARY_ALL = 'All environments';
/** Environment column of the list: "All environments" for untargeted rules, otherwise the targeted names. */
export function environmentSummary(envIds: string[], names: Record<string, string>): string {
  if (envIds.length === 0) return ENVIRONMENT_SUMMARY_ALL;
  return envIds.map((id) => names[id] ?? id.slice(0, 8)).join(', ');
}
