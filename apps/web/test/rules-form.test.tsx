import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RuleForm } from '../components/rule-form';
import { RuleList } from '../components/rule-list';
import { RuleFirings } from '../components/rule-firings';
import { RuleControls } from '../components/rule-controls';
import { ORG_NAV } from '../lib/nav';
import { can } from '../lib/rbac';
import {
  buildCreateRequest, buildParams, buildUpdateRequest, describeRuleError, emptyForm, environmentSummary, errorsByField, formFromRule, validateForm, type RuleDto,
} from '../app/orgs/[orgId]/rules/form-logic';
import type { ProjectOption } from '../app/orgs/[orgId]/rules/api';

const projects: ProjectOption[] = [{ id: 'p1', name: 'Checkout', environments: [{ id: 'e-prod', name: 'production' }, { id: 'e-stg', name: 'staging' }] }];
const rule = (over: Partial<RuleDto> = {}): RuleDto => ({
  id: 'r1', project_id: 'p1', service_id: null, name: 'High errors', description: null, enabled: true, condition_type: 'error_count_threshold', params: { threshold: 7 },
  window_seconds: 300, eval_interval_seconds: 60, severity: 'high', correlation_scope: 'service', cooldown_seconds: 300, actions: { open_incident: true }, version: 3, environment_ids: [], ...over,
});
const valid = () => ({ ...emptyForm('p1'), name: 'x' });

describe('form logic', () => {
  it('defaults: all environments (empty target set), open-incident action on, scheduled window values', () => {
    const f = emptyForm('p1');
    expect(f.environmentIds).toEqual([]);
    expect(f.openIncident).toBe(true);
    expect(buildCreateRequest({ ...f, name: ' n ' })).toMatchObject({ project_id: 'p1', environment_ids: [], name: 'n', condition_type: 'error_count_threshold', window_seconds: 300, eval_interval_seconds: 60, actions: { open_incident: true } });
  });

  it('typed params per condition type; empty optional fields are omitted; fast-path types carry no window or interval', () => {
    expect(buildParams({ ...valid(), threshold: '12', groupId: ' ', minSeverity: '', handled: '' })).toEqual({ threshold: 12 });
    expect(buildParams({ ...valid(), threshold: '12', groupId: 'abc', minSeverity: 'warn', handled: 'false' })).toEqual({ threshold: 12, group_id: 'abc', min_severity: 'warn', handled: false });
    expect(buildParams({ ...valid(), conditionType: 'new_error_group', minSeverity: 'error' })).toEqual({ min_severity: 'error' });
    expect(buildParams({ ...valid(), conditionType: 'error_regression' })).toEqual({});
    expect(buildParams({ ...valid(), conditionType: 'metric_threshold', seriesName: 's', metricThreshold: '2.5' })).toEqual({ series_name: 's', aggregation: 'avg', operator: 'gt', threshold: 2.5, min_points: 1 });
    const fast = buildCreateRequest({ ...valid(), conditionType: 'new_error_group' });
    expect('window_seconds' in fast).toBe(false);
    expect('eval_interval_seconds' in fast).toBe(false);
  });

  it('validation uses the shared rules and the same field paths as the API invalid_params errors', () => {
    expect(validateForm(valid())).toEqual([]);
    const bad = validateForm({ ...valid(), name: '', projectId: '', threshold: '0', windowSeconds: '10', evalIntervalSeconds: 'x', cooldownSeconds: '5', openIncident: false });
    expect(bad.map((e) => e.path).sort()).toEqual(['actions', 'cooldown_seconds', 'eval_interval_seconds', 'name', 'params.threshold', 'project_id', 'window_seconds'].sort());
    expect(validateForm({ ...valid(), threshold: '' }).map((e) => e.path)).toEqual(['params.threshold']);
    expect(validateForm({ ...valid(), threshold: '1.5' }).map((e) => e.path)).toEqual(['params.threshold']);
    expect(validateForm({ ...valid(), conditionType: 'metric_threshold' }).map((e) => e.path)).toEqual(expect.arrayContaining(['params.series_name', 'params.threshold']));
    expect(validateForm({ ...valid(), conditionType: 'error_regression', windowSeconds: '' })).toEqual([]);
  });

  it('edit round trip: formFromRule then buildUpdateRequest sends expected_version and never project_id or condition_type', () => {
    const r = rule({ environment_ids: ['e-stg'], description: 'd', params: { threshold: 7, min_severity: 'error', handled: true } });
    const f = formFromRule(r);
    expect(f).toMatchObject({ threshold: '7', minSeverity: 'error', handled: 'true', environmentIds: ['e-stg'], windowSeconds: '300', openIncident: true });
    const u = buildUpdateRequest(f, 3);
    expect(u).toMatchObject({ expected_version: 3, name: 'High errors', environment_ids: ['e-stg'], params: { threshold: 7, min_severity: 'error', handled: true }, window_seconds: 300 });
    expect('project_id' in u).toBe(false);
    expect('condition_type' in u).toBe(false);
  });

  it('server errors map to per-field messages (invalid_params, name_taken) and friendly general messages', () => {
    const d = describeRuleError(422, 'invalid_params', 'rule parameters are invalid', [{ path: 'params.threshold', message: 'threshold must be an integer' }, { path: 'params.threshold', message: 'second' }, { path: 'window_seconds', message: 'bad' }]);
    expect(d.fields).toEqual({ 'params.threshold': 'threshold must be an integer', window_seconds: 'bad' });
    expect(d.message).toBe('Fix the highlighted fields.');
    expect(describeRuleError(409, 'name_taken', 'x').fields.name).toBeTruthy();
    expect(describeRuleError(409, 'version_conflict', 'x').message).toMatch(/changed by someone else/);
    expect(describeRuleError(429, 'rate_limited', 'x').message).toMatch(/Too many tests/);
    expect(errorsByField(undefined)).toEqual({});
  });

  it('environment summary says All environments for untargeted rules', () => {
    expect(environmentSummary([], {})).toBe('All environments');
    expect(environmentSummary(['a', 'b'], { a: 'production', b: 'staging' })).toBe('production, staging');
  });

  it('the rules navigation entry is enabled for rule.read holders', () => {
    const entry = ORG_NAV.find((n) => n.href === 'rules')!;
    expect(entry.enabled).toBe(true);
    expect(entry.permission).toBe('rule.read');
  });
});

describe('RuleForm rendering and permissions', () => {
  const render = (role: Parameters<typeof can>[0], extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(createElement(RuleForm, { orgId: 'o1', role, projects, initial: emptyForm('p1'), actions: {}, ...extra } as never));

  it('admins get an editable form: All environments checked by default, per-environment boxes, typed sub-form, open-incident checkbox, disabled channel picker with a note', () => {
    const html = render('admin');
    expect(html).toContain('All environments');
    expect(html).toMatch(/name="all_environments"[^>]*checked/);
    expect(html).toContain('production');
    expect(html).toContain('staging');
    expect(html).toContain('data-subform="ErrorCountParams"');
    expect(html).toContain('Open an incident');
    expect(html).toMatch(/<select name="channel_ids" disabled/);
    expect(html).toContain('Notification channels can be attached once channels exist');
    expect(html).toContain('Create rule');
    expect(html).not.toContain('can view this rule but not change');
    expect(html).not.toMatch(/<fieldset disabled/);
  });

  it('viewers and engineers see a read-only form: fieldset disabled, explanation, no submit and no test buttons', () => {
    for (const role of ['viewer', 'engineer'] as const) {
      const html = render(role, { ruleId: 'r1', version: 3, initial: formFromRule(rule()) });
      expect(html, role).toMatch(/<fieldset disabled/);
      expect(html).toContain('can view this rule but not change');
      expect(html).not.toContain('Save changes');
      expect(html).not.toContain('Test rule');
      expect(html).toContain('High errors');
    }
  });

  it('edit mode: Test rule and Save changes appear for managers; condition type and project are locked; fast-path rules hide the window fields', () => {
    const html = render('owner', { ruleId: 'r1', version: 3, initial: formFromRule(rule()) });
    expect(html).toContain('Save changes');
    expect(html).toContain('Test rule');
    expect(html).toMatch(/<select name="condition_type" disabled/);
    expect(html).toMatch(/<select name="project_id" disabled/);
    const fast = render('owner', { ruleId: 'r2', version: 1, initial: formFromRule(rule({ condition_type: 'new_error_group', params: {}, window_seconds: null, eval_interval_seconds: null })) });
    expect(fast).toContain('data-subform="NewGroupParams"');
    expect(fast).not.toContain('name="window_seconds"');
  });

  it('create mode: the Test rule button is present but disabled until the rule is saved', () => {
    const html = render('admin');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Test rule<\/button>/);
  });

  it('metric_threshold shows its sub-form with the evaluation note', () => {
    const html = render('admin', { initial: { ...emptyForm('p1'), conditionType: 'metric_threshold' } });
    expect(html).toContain('data-subform="MetricParams"');
    expect(html).toContain('never fire');
  });
});

describe('list, firings and controls', () => {
  const NOW = Date.parse('2026-11-18T12:00:00Z');
  it('lists rules with environment summary, condition, severity, state and links; hostile names are inert text', () => {
    const XSS = '<img src=x onerror=alert(1)>';
    const html = renderToStaticMarkup(createElement(RuleList, {
      orgId: 'o1', role: 'viewer', projectNames: { p1: 'Checkout' }, envNames: { 'e-stg': 'staging' }, now: NOW,
      items: [rule({ name: XSS, state: 'firing', last_fired_at: '2026-11-18T11:58:00Z' }), rule({ id: 'r2', name: 'Targeted', environment_ids: ['e-stg'], enabled: false })],
    }));
    expect(html).toContain('All environments');
    expect(html).toContain('staging');
    expect(html).toContain('7+ errors in 5m');
    expect(html).toContain('/orgs/o1/rules/r1');
    expect(html).toContain('firing');
    expect(html).toContain('2m ago');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('empty state differs by role (admins are invited to create, viewers are not)', () => {
    const e = (role: 'viewer' | 'admin') => renderToStaticMarkup(createElement(RuleList, { orgId: 'o', items: [], role, projectNames: {}, envNames: {} }));
    expect(e('admin')).toContain('Create one');
    expect(e('viewer')).toContain('An admin can create rules');
  });

  it('firings table shows kind, environment and an incident link only when linked', () => {
    const html = renderToStaticMarkup(createElement(RuleFirings, {
      orgId: 'o1', envNames: { 'e-prod': 'production' }, now: NOW,
      items: [
        { id: 'f1', kind: 'fired', environment_id: 'e-prod', fired_at: '2026-11-18T11:59:00Z', observed_value: 12, window_start: null, window_end: null, subject_type: null, subject_id: null, incident_id: 'inc1' },
        { id: 'f2', kind: 'signal', environment_id: 'e-prod', fired_at: '2026-11-18T11:00:00Z', observed_value: null, window_start: null, window_end: null, subject_type: null, subject_id: null, incident_id: null },
      ],
    }));
    expect(html).toContain('production');
    expect(html).toContain('/orgs/o1/incidents/inc1');
    expect(html.match(/incidents\//g)).toHaveLength(1);
    expect(renderToStaticMarkup(createElement(RuleFirings, { orgId: 'o', items: [], envNames: {} }))).toContain('has not fired yet');
  });

  it('enable/disable and delete controls render only for rule.manage holders', () => {
    const noop = async () => ({});
    const ctl = (role: 'viewer' | 'engineer' | 'admin' | 'owner') => renderToStaticMarkup(createElement(RuleControls, { role, enabled: true, version: 1, toggle: noop, remove: noop }));
    expect(ctl('viewer')).toBe('');
    expect(ctl('engineer')).toBe('');
    expect(ctl('admin')).toContain('Disable rule');
    expect(ctl('owner')).toContain('Delete rule');
    expect(can('engineer', 'rule.manage')).toBe(false);
    expect(can('viewer', 'rule.read')).toBe(true);
  });
});
