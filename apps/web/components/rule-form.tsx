'use client';
import { useState, useTransition } from 'react';
import { can, type Role } from '../lib/rbac';
import {
  CONDITION_LABELS, CORRELATION_SCOPES, EVENT_SEVERITIES, METRIC_AGGREGATIONS, METRIC_OPERATORS, RULE_CONDITION_TYPES, RULE_SEVERITIES,
  isFastPathType, validateForm, errorsByField, type RuleFormValues,
} from '../app/orgs/[orgId]/rules/form-logic';
import type { ProjectOption } from '../app/orgs/[orgId]/rules/api';
import type { RuleActionState, TestActionState, TestResult } from '../app/actions/rules';
import type { ChannelOption } from '../app/orgs/[orgId]/channels/api';
import { ChannelPicker } from './channel-picker';

export interface RuleFormActions {
  create?: (values: RuleFormValues) => Promise<RuleActionState>;
  update?: (expectedVersion: number, values: RuleFormValues) => Promise<RuleActionState>;
  test?: (environmentId?: string) => Promise<TestActionState>;
}
export interface RuleFormProps {
  orgId: string;
  /** Role of the viewer in the organization: controls are hidden/disabled unless it holds `rule.manage` (the API enforces it anyway). */
  role: Role;
  projects: ProjectOption[];
  initial: RuleFormValues;
  /** Present when editing an existing rule. */
  ruleId?: string;
  version?: number;
  actions?: RuleFormActions;
  /** Notification channels the viewer may attach (task 3.13). Absent or empty keeps the picker disabled with a note. */
  channels?: ChannelOption[];
}

const Err = ({ errors, path }: { errors: Record<string, string>; path: string }) =>
  errors[path] ? <div className="error field-error" role="alert" data-field={path}>{errors[path]}</div> : null;

/** Renders `window_seconds` style numbers as an input; all values stay strings until the request is built. */
function Field({ label, children, errors, path, hint }: { label: string; children: React.ReactNode; errors: Record<string, string>; path: string; hint?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <span className="muted">{hint}</span>}
      <Err errors={errors} path={path} />
    </label>
  );
}

export function TestResults({ results, envNames }: { results: TestResult[]; envNames: Record<string, string> }) {
  return (
    <table aria-label="Test results">
      <thead><tr><th>Environment</th><th>Would fire</th><th>Observed</th><th>Window</th><th>Groups</th></tr></thead>
      <tbody>
        {results.map((r) => (
          <tr key={r.environment_id}>
            <td>{envNames[r.environment_id] ?? r.environment_id.slice(0, 8)}</td>
            <td>{r.reason ? <span className="muted">no ({r.reason.replace(/_/g, ' ')})</span> : r.would_fire ? <strong>yes</strong> : 'no'}</td>
            <td className="num">{r.observed_value ?? '-'}</td>
            <td className="muted">{r.window_start} to {r.window_end}</td>
            <td className="muted">{r.sample_group_ids.length ? r.sample_group_ids.map((g) => g.slice(0, 8)).join(', ') : '-'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RuleForm({ orgId, role, projects, initial, ruleId, version, actions, channels }: RuleFormProps) {
  const [v, setV] = useState<RuleFormValues>(initial);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
  const [testState, setTestState] = useState<TestActionState | null>(null);
  const [pending, start] = useTransition();
  const editing = ruleId !== undefined;
  const readOnly = !can(role, 'rule.manage');
  const project = projects.find((p) => p.id === v.projectId);
  const envs = project?.environments ?? [];
  const envNames = Object.fromEntries(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name])));
  const set = <K extends keyof RuleFormValues>(k: K, val: RuleFormValues[K]) => setV((cur) => ({ ...cur, [k]: val }));
  const fast = isFastPathType(v.conditionType);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const local = validateForm(v);
    setTestState(null);
    if (local.length) { setFields(errorsByField(local)); setMessage({ kind: 'error', text: 'Fix the highlighted fields.' }); return; }
    setFields({}); setMessage(null);
    start(async () => {
      const r = editing ? await actions?.update?.(version ?? 0, v) : await actions?.create?.(v);
      if (!r) return;
      setFields(r.fields ?? {});
      if (r.error) setMessage({ kind: 'error', text: r.error });
      else if (r.ok) setMessage({ kind: 'ok', text: r.ok });
    });
  };
  const runTest = (environmentId?: string) => start(async () => { setTestState((await actions?.test?.(environmentId)) ?? null); });
  const toggleEnv = (id: string, on: boolean) => set('environmentIds', on ? [...new Set([...v.environmentIds, id])] : v.environmentIds.filter((x) => x !== id));
  const allEnvs = v.environmentIds.length === 0;

  return (
    <form onSubmit={submit} className="form rule-form" aria-label={editing ? 'Edit rule' : 'New rule'}>
      {readOnly && <p className="muted" role="note">You can view this rule but not change it. Rules are managed by admins and owners.</p>}
      <fieldset disabled={readOnly || pending} style={{ border: 0, padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Field label="Name" errors={fields} path="name"><input name="name" value={v.name} maxLength={120} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="Description" errors={fields} path="description"><textarea name="description" value={v.description} maxLength={1000} onChange={(e) => set('description', e.target.value)} /></Field>
        <Field label="Project" errors={fields} path="project_id">
          <select name="project_id" value={v.projectId} disabled={readOnly || pending || editing} onChange={(e) => setV((cur) => ({ ...cur, projectId: e.target.value, environmentIds: [] }))}>
            {!editing && <option value="">Choose a project</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>

        <div className="field" role="group" aria-label="Environments">
          <span>Environments</span>
          <label><input type="checkbox" name="all_environments" checked={allEnvs} onChange={(e) => { if (e.target.checked) set('environmentIds', []); }} /> All environments</label>
          {envs.map((env) => (
            <label key={env.id}><input type="checkbox" name="environment_ids" value={env.id} checked={v.environmentIds.includes(env.id)} onChange={(e) => toggleEnv(env.id, e.target.checked)} /> {env.name}</label>
          ))}
          <span className="muted">Without a selection the rule applies to every environment of the project.</span>
          <Err errors={fields} path="environment_ids" />
        </div>

        <Field label="Condition" errors={fields} path="condition_type">
          <select name="condition_type" value={v.conditionType} disabled={readOnly || pending || editing} onChange={(e) => set('conditionType', e.target.value)}>
            {RULE_CONDITION_TYPES.map((t) => <option key={t} value={t}>{CONDITION_LABELS[t] ?? t}</option>)}
          </select>
        </Field>

        {v.conditionType === 'error_count_threshold' && (
          <div className="subform" data-subform="ErrorCountParams">
            <Field label="Threshold (errors)" errors={fields} path="params.threshold"><input name="threshold" inputMode="numeric" value={v.threshold} onChange={(e) => set('threshold', e.target.value)} /></Field>
            <Field label="Only this error group id (optional)" errors={fields} path="params.group_id"><input name="group_id" value={v.groupId} onChange={(e) => set('groupId', e.target.value)} /></Field>
            <Field label="Minimum severity (optional)" errors={fields} path="params.min_severity">
              <select name="min_severity" value={v.minSeverity} onChange={(e) => set('minSeverity', e.target.value)}><option value="">Any</option>{EVENT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}</select>
            </Field>
            <Field label="Handled errors (optional)" errors={fields} path="params.handled">
              <select name="handled" value={v.handled} onChange={(e) => set('handled', e.target.value as RuleFormValues['handled'])}><option value="">Both</option><option value="true">Handled only</option><option value="false">Unhandled only</option></select>
            </Field>
          </div>
        )}
        {v.conditionType === 'new_error_group' && (
          <div className="subform" data-subform="NewGroupParams">
            <Field label="Minimum severity (optional)" errors={fields} path="params.min_severity">
              <select name="min_severity" value={v.minSeverity} onChange={(e) => set('minSeverity', e.target.value)}><option value="">Any</option>{EVENT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}</select>
            </Field>
          </div>
        )}
        {(v.conditionType === 'error_regression' || v.conditionType === 'deployment_failed') && <p className="muted" data-subform="NoParams">This condition has no parameters.</p>}
        {v.conditionType === 'metric_threshold' && (
          <div className="subform" data-subform="MetricParams">
            <p className="muted" role="note">The aggregate of every series with this name (all attribute variants) over the rule window is compared to the threshold. Windows with no data or fewer points than the minimum never fire.</p>
            <Field label="Series name" errors={fields} path="params.series_name"><input name="series_name" value={v.seriesName} onChange={(e) => set('seriesName', e.target.value)} /></Field>
            <Field label="Aggregation" errors={fields} path="params.aggregation"><select name="aggregation" value={v.aggregation} onChange={(e) => set('aggregation', e.target.value)}>{METRIC_AGGREGATIONS.map((a) => <option key={a} value={a}>{a}</option>)}</select></Field>
            <Field label="Operator" errors={fields} path="params.operator"><select name="operator" value={v.operator} onChange={(e) => set('operator', e.target.value)}>{METRIC_OPERATORS.map((o) => <option key={o} value={o}>{o}</option>)}</select></Field>
            <Field label="Threshold" errors={fields} path="params.threshold"><input name="metric_threshold" inputMode="decimal" value={v.metricThreshold} onChange={(e) => set('metricThreshold', e.target.value)} /></Field>
            <Field label="Minimum points" errors={fields} path="params.min_points"><input name="min_points" inputMode="numeric" value={v.minPoints} onChange={(e) => set('minPoints', e.target.value)} /></Field>
          </div>
        )}

        {!fast && (
          <>
            <Field label="Window (seconds)" errors={fields} path="window_seconds"><input name="window_seconds" inputMode="numeric" value={v.windowSeconds} onChange={(e) => set('windowSeconds', e.target.value)} /></Field>
            <Field label="Evaluate every (seconds)" errors={fields} path="eval_interval_seconds"><input name="eval_interval_seconds" inputMode="numeric" value={v.evalIntervalSeconds} onChange={(e) => set('evalIntervalSeconds', e.target.value)} /></Field>
          </>
        )}
        <Field label="Severity" errors={fields} path="severity"><select name="severity" value={v.severity} onChange={(e) => set('severity', e.target.value)}>{RULE_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}</select></Field>
        <Field label="Group incidents by" errors={fields} path="correlation_scope"><select name="correlation_scope" value={v.correlationScope} onChange={(e) => set('correlationScope', e.target.value)}>{CORRELATION_SCOPES.map((s) => <option key={s} value={s}>{s}</option>)}</select></Field>
        <Field label="Cooldown (seconds)" errors={fields} path="cooldown_seconds"><input name="cooldown_seconds" inputMode="numeric" value={v.cooldownSeconds} onChange={(e) => set('cooldownSeconds', e.target.value)} /></Field>
        <label><input type="checkbox" name="enabled" checked={v.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Enabled</label>

        <div className="field" role="group" aria-label="Actions">
          <span>Actions</span>
          <label><input type="checkbox" name="open_incident" checked={v.openIncident} onChange={(e) => set('openIncident', e.target.checked)} /> Open an incident</label>
          {channels && channels.length > 0
            ? <ChannelPicker channels={channels} selected={v.channelIds ?? []} onChange={(ids) => set('channelIds', ids)} disabled={readOnly || pending} />
            : (
              <>
                <label>
                  Notification channels
                  <select name="channel_ids" disabled aria-describedby="channels-note"><option>None available</option></select>
                </label>
                <span id="channels-note" className="muted">Notification channels can be attached once channels exist.</span>
              </>
            )}
          <Err errors={fields} path="actions" />
          <Err errors={fields} path="actions.notify.channel_ids" />
        </div>
      </fieldset>

      {message && <div className={message.kind === 'error' ? 'error' : 'ok'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}
      {!readOnly && (
        <div>
          <button type="submit" disabled={pending}>{pending ? 'Working...' : editing ? 'Save changes' : 'Create rule'}</button>{' '}
          {editing
            ? <button type="button" disabled={pending} onClick={() => runTest()}>Test rule</button>
            : <button type="button" disabled title="Save the rule first: the test runs against the stored rule">Test rule</button>}
          {!editing && <span className="muted"> Save the rule first to test it.</span>}
        </div>
      )}
      {editing && !readOnly && envs.length > 1 && (
        <p className="muted">Test one environment: {(v.environmentIds.length ? v.environmentIds : envs.map((e) => e.id)).map((id) => <button key={id} type="button" disabled={pending} onClick={() => runTest(id)}>{envNames[id] ?? id.slice(0, 8)}</button>)}</p>
      )}
      {testState?.error && <div className="error" role="alert">{testState.error}</div>}
      {testState?.results && <TestResults results={testState.results} envNames={envNames} />}
      <input type="hidden" name="org_id" value={orgId} />
    </form>
  );
}
