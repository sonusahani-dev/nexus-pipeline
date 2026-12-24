// Task 3.13: channel pages. Metadata only (no URL, secret or recipient list can be rendered), secret shown once, read-only view for engineers, picker in the rule form.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChannelControls } from '../components/channel-controls';
import { ChannelDeliveries } from '../components/channel-deliveries';
import { ChannelForm, SecretOnce } from '../components/channel-form';
import { ChannelList } from '../components/channel-list';
import { ChannelPicker } from '../components/channel-picker';
import { RuleForm } from '../components/rule-form';
import { ORG_NAV } from '../lib/nav';
import { can } from '../lib/rbac';
import {
  VERIFY_CURL_SNIPPET, VERIFY_NODE_SNIPPET, buildCreateBody, buildUpdateBody, describeChannelError, emptyChannelForm, routingSummary, validateChannelForm, type ChannelFormValues,
} from '../app/orgs/[orgId]/channels/form-logic';
import type { ChannelDto, DeliveryDto } from '../app/orgs/[orgId]/channels/api';
import { buildCreateRequest, emptyForm, formFromRule, validateForm, type RuleDto } from '../app/orgs/[orgId]/rules/form-logic';

const channel = (over: Partial<ChannelDto> = {}): ChannelDto => ({
  id: 'c1', type: 'webhook', name: 'Pager hook', project_id: null, display_hint: 'https://hooks.example.com/…', min_severity: 'high', event_kinds: ['created', 'reopened'],
  enabled: true, disabled_reason: null, health: 'healthy', consecutive_failures: 0, last_success_at: '2026-11-18T10:00:00Z', last_failure_at: null,
  created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', version: 1, ...over,
});
const delivery = (over: Partial<DeliveryDto> = {}): DeliveryDto => ({
  id: 'd1', kind: 'incident', event_type: 'incident.created', subject_type: 'incident', subject_id: 'i1', state: 'delivered', attempts: 1, next_attempt_at: null, last_error: null,
  last_http_status: 200, skip_reason: null, created_at: '2026-11-18T10:00:00Z', updated_at: '2026-11-18T10:00:01Z', sent_at: '2026-11-18T10:00:01Z', ...over,
});
const NOW = Date.parse('2026-11-18T10:05:00Z');
const valid = (): ChannelFormValues => ({ ...emptyChannelForm(), name: 'n', url: 'https://hooks.example.com/x' });

describe('form logic', () => {
  it('webhook: https URL required on create, optional on edit; email: 1 to 10 recipients; name, severity and events are always checked', () => {
    expect(validateChannelForm(valid(), false)).toEqual([]);
    expect(validateChannelForm({ ...valid(), url: '' }, false).map((e) => e.path)).toEqual(['url']);
    expect(validateChannelForm({ ...valid(), url: 'http://hooks.example.com' }, false)[0]!.message).toMatch(/https/);
    expect(validateChannelForm({ ...valid(), url: '' }, true)).toEqual([]); // edit: keep the stored destination
    expect(validateChannelForm({ ...valid(), url: 'http://x' }, true).map((e) => e.path)).toEqual(['url']);
    expect(validateChannelForm({ ...valid(), name: ' ' }, false).map((e) => e.path)).toContain('name');
    expect(validateChannelForm({ ...valid(), name: 'x'.repeat(81) }, false).map((e) => e.path)).toContain('name');
    expect(validateChannelForm({ ...valid(), eventKinds: [] }, false).map((e) => e.path)).toEqual(['event_kinds']);
    expect(validateChannelForm({ ...valid(), minSeverity: 'urgent' }, false).map((e) => e.path)).toEqual(['min_severity']);
    const email = { ...valid(), type: 'email' as const, url: '' };
    expect(validateChannelForm(email, false).map((e) => e.path)).toEqual(['recipient_user_ids']);
    expect(validateChannelForm({ ...email, recipientUserIds: ['u1'] }, false)).toEqual([]);
    expect(validateChannelForm({ ...email, recipientUserIds: Array.from({ length: 11 }, (_, i) => `u${i}`) }, false).map((e) => e.path)).toEqual(['recipient_user_ids']);
    expect(validateChannelForm(email, true)).toEqual([]);
  });

  it('request bodies: trimmed, org-wide project becomes null, update keeps the stored destination when nothing new is entered, no tenant field is ever sent', () => {
    expect(buildCreateBody({ ...valid(), name: '  hook ', url: ' https://hooks.example.com/x ' })).toEqual({ type: 'webhook', name: 'hook', url: 'https://hooks.example.com/x', project_id: null, min_severity: 'high', event_kinds: ['created', 'reopened', 'severity_raised'] });
    expect(buildCreateBody({ ...valid(), type: 'email', recipientUserIds: ['u1'], projectId: 'p1' })).toEqual({ type: 'email', recipient_user_ids: ['u1'], name: 'n', project_id: 'p1', min_severity: 'high', event_kinds: ['created', 'reopened', 'severity_raised'] });
    expect(buildUpdateBody({ ...valid(), url: '' })).not.toHaveProperty('url');
    expect(buildUpdateBody({ ...valid(), url: 'https://new.example.com/x' })).toHaveProperty('url', 'https://new.example.com/x');
    expect(buildUpdateBody({ ...valid(), type: 'email', recipientUserIds: [] })).not.toHaveProperty('recipient_user_ids');
    for (const b of [buildCreateBody(valid()), buildUpdateBody(valid())]) expect(Object.keys(b)).not.toContain('organization_id');
  });

  it('API errors map to readable messages and per-field errors (no raw server text for the known codes)', () => {
    expect(describeChannelError(409, 'channel_name_taken', 'x').fields.name).toBeTruthy();
    expect(describeChannelError(409, 'email_provider_not_configured', 'x').message).toMatch(/no mail provider/);
    expect(describeChannelError(422, 'invalid_webhook_url', 'x', [{ path: 'url', message: 'the url must be a public https address' }]).fields.url).toMatch(/public https/);
    expect(describeChannelError(422, 'invalid_recipients', 'x').fields.recipient_user_ids).toBeTruthy();
    expect(describeChannelError(429, 'test_rate_limited', 'x').message).toMatch(/Too many test sends/);
    expect(describeChannelError(403, 'forbidden', 'x').message).toMatch(/permission/);
    expect(describeChannelError(404, 'not_found', 'x').message).toMatch(/not found/);
    expect(describeChannelError(400, 'validation_failed', 'bad', [{ path: 'name', message: 'too long' }]).fields).toEqual({ name: 'too long' });
  });

  it('routing summary and the verification snippets (the snippets contain no secret and name the headers)', () => {
    expect(routingSummary({ min_severity: 'high', event_kinds: ['created', 'resolved'], project_id: null })).toBe('high+ in all projects: Incident opened, Incident resolved');
    expect(routingSummary({ min_severity: 'low', event_kinds: ['created'], project_id: 'p1' }, { p1: 'Checkout' })).toContain('Checkout');
    expect(VERIFY_NODE_SNIPPET).toContain('timingSafeEqual');
    expect(VERIFY_NODE_SNIPPET).toContain('300');
    expect(VERIFY_CURL_SNIPPET).toContain('X-Nexus-Delivery-Id');
    expect(VERIFY_NODE_SNIPPET + VERIFY_CURL_SNIPPET).not.toMatch(/whsec_[0-9a-f]{8}/);
  });
});

describe('ChannelList (metadata only)', () => {
  it('renders names, type, masked destination, routing and health; user data is escaped; no URL path, secret or recipient can appear', () => {
    const html = renderToStaticMarkup(createElement(ChannelList, {
      orgId: 'o1', role: 'engineer', projectNames: {}, now: NOW,
      items: [channel({ name: '<script>alert(1)</script>' }), channel({ id: 'c2', type: 'email', name: 'Oncall', display_hint: '3 recipients', health: 'disabled', enabled: false, disabled_reason: 'too_many_failures', last_failure_at: '2026-11-18T09:00:00Z' })],
    }));
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('https://hooks.example.com/…');
    expect(html).toContain('3 recipients');
    expect(html).toContain('disabled after repeated failures');
    expect(html).toContain('href="/orgs/o1/channels/c1"');
    expect(html).toContain('5m ago');
    expect(html).not.toMatch(/whsec_|signing|secret|recipient_user_ids/i);
  });
  it('empty state differs by role', () => {
    expect(renderToStaticMarkup(createElement(ChannelList, { orgId: 'o1', role: 'admin', items: [], projectNames: {} }))).toContain('Create one');
    expect(renderToStaticMarkup(createElement(ChannelList, { orgId: 'o1', role: 'engineer', items: [], projectNames: {} }))).toContain('An admin can create channels');
  });
});

describe('ChannelForm', () => {
  const members = [{ userId: 'u1', name: 'Ada', email: 'ada@example.com' }, { userId: 'u2', name: 'Bob', email: 'bob@example.com' }];
  const render = (props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ChannelForm, { orgId: 'o1', initial: emptyChannelForm(), members, projects: [{ id: 'p1', name: 'Checkout' }], actions: {}, ...props } as never));

  it('create: type, name, URL, project, severity and event checkboxes; Slack is not offered', () => {
    const html = render();
    expect(html).toContain('aria-label="New channel"');
    expect(html).toContain('Webhook (signed HTTPS POST)');
    expect(html).toContain('Email (organization members)');
    expect(html).not.toMatch(/slack/i);
    expect(html).toContain('name="url"');
    expect(html).toContain('Create channel');
    for (const k of ['Incident opened', 'Incident reopened', 'Severity raised', 'Incident resolved']) expect(html).toContain(k);
  });
  it('email: member picker lists name and email of ORGANIZATION members', () => {
    const html = render({ initial: { ...emptyChannelForm(), type: 'email' } });
    expect(html).toContain('name="recipient_user_ids"');
    expect(html).toContain('Ada');
    expect(html).toContain('ada@example.com');
    expect(html).not.toContain('name="url"');
  });
  it('edit: the destination is NEVER shown (empty input, masked hint only), the type is locked', () => {
    const html = render({ editing: { type: 'webhook', displayHint: 'https://hooks.example.com/…' }, initial: { ...emptyChannelForm(), name: 'Pager hook' } });
    expect(html).toContain('aria-label="Edit channel"');
    expect(html).toContain('Leave empty to keep the current destination');
    expect(html).toContain('Current destination: https://hooks.example.com/…');
    expect(html).toMatch(/<select name="type"[^>]*disabled/);
    expect(html).toContain('Save changes');
    expect(html).not.toMatch(/value="https:/);
  });
  it('read-only (engineer, channel.read): explanatory note, disabled fields, no submit button', () => {
    const html = render({ readOnly: true, editing: { type: 'webhook', displayHint: 'https://hooks.example.com/…' } });
    expect(html).toContain('You can view this channel but not change it');
    expect(html).toMatch(/<fieldset disabled/);
    expect(html).not.toContain('Save changes');
    expect(html).not.toContain('type="submit"');
  });
});

describe('the signing secret is shown once', () => {
  it('SecretOnce renders the secret with the copy notice and warns that it cannot be retrieved; nothing else in the module renders a secret', () => {
    const html = renderToStaticMarkup(createElement(SecretOnce, { secret: 'whsec_abc123' }));
    expect(html).toContain('whsec_abc123');
    expect(html).toContain('shown only once');
    expect(html).toContain('cannot be retrieved later');
    expect(html).toContain('Copy');
    expect(renderToStaticMarkup(createElement(ChannelForm, { orgId: 'o', initial: emptyChannelForm(), members: [], projects: [], actions: {} } as never))).not.toContain('signing-secret');
    expect(renderToStaticMarkup(createElement(ChannelList, { orgId: 'o', items: [channel()], role: 'admin', projectNames: {} }))).not.toContain('signing-secret');
  });
});

describe('ChannelDeliveries', () => {
  it('shows state, attempts, time and generic result; skipped rows show why; never a body or payload', () => {
    const html = renderToStaticMarkup(createElement(ChannelDeliveries, {
      now: NOW,
      items: [
        delivery(),
        delivery({ id: 'd2', state: 'failed', attempts: 7, last_error: 'http_5xx', last_http_status: 503 }),
        delivery({ id: 'd3', state: 'retrying', attempts: 2, last_error: 'timeout', last_http_status: null, next_attempt_at: '2026-11-18T10:06:30Z' }),
        delivery({ id: 'd4', state: 'suppressed', attempts: 0, skip_reason: 'suppressed', last_http_status: null }),
        delivery({ id: 'd5', kind: 'test', event_type: 'test', state: 'queued', attempts: 0, last_http_status: null }),
      ],
    }));
    expect(html).toContain('HTTP 200');
    expect(html).toContain('server error (5xx) (HTTP 503)');
    expect(html).toContain('timed out');
    expect(html).toContain('incident suppressed');
    expect(html).toContain('skipped');
    expect(html).toContain('test</span>');
    expect(html).toContain('10:06:30 UTC');
    expect(html).not.toMatch(/payload|signature|whsec_/i);
    expect(renderToStaticMarkup(createElement(ChannelDeliveries, { items: [] }))).toContain('No deliveries yet');
  });
});

describe('ChannelControls visibility', () => {
  const actions = { toggle: async () => ({}), remove: async () => ({}), test: async () => ({}), rotate: async () => ({}), status: async () => null };
  const render = (role: string, type: 'webhook' | 'email' = 'webhook') => renderToStaticMarkup(createElement(ChannelControls, { role, enabled: true, type, actions } as never));
  it('only channel.manage roles see the controls; engineers and viewers get nothing', () => {
    expect(render('engineer')).toBe('');
    expect(render('viewer')).toBe('');
    for (const r of ['admin', 'owner']) {
      const html = render(r);
      expect(html).toContain('Send test');
      expect(html).toContain('Disable channel');
      expect(html).toContain('Rotate secret');
      expect(html).toContain('Delete channel');
    }
    expect(render('admin', 'email')).not.toContain('Rotate secret');
  });
});

describe('navigation and the rule form picker', () => {
  it('the channels entry is enabled, needs channel.read: engineers, admins and owners see it, viewers do not', () => {
    const e = ORG_NAV.find((n) => n.href === 'channels')!;
    expect(e).toMatchObject({ enabled: true, permission: 'channel.read' });
    expect(can('viewer', e.permission)).toBe(false);
    for (const r of ['engineer', 'admin', 'owner'] as const) expect(can(r, e.permission)).toBe(true);
  });

  const projects = [{ id: 'p1', name: 'Checkout', environments: [{ id: 'e1', name: 'production' }] }];
  const channels = [{ id: 'c1', name: 'Pager hook', type: 'webhook', enabled: true }, { id: 'c2', name: 'Oncall', type: 'email', enabled: false }];
  const render = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(RuleForm, { orgId: 'o1', role: 'admin', projects, initial: emptyForm('p1'), actions: {}, ...props } as never));

  it('with channels the picker is ENABLED and lists them; without channels the disabled placeholder stays', () => {
    const on = render({ channels });
    expect(on).toContain('aria-label="Notification channels"');
    expect(on).toMatch(/<input type="checkbox" name="channel_ids" value="c1"/);
    expect(on).not.toMatch(/<input[^>]*name="channel_ids"[^>]*disabled/);
    expect(on).toContain('Pager hook');
    expect(on).toContain('(email, disabled)');
    expect(on).not.toContain('Notification channels can be attached once channels exist');
    const off = render({ channels: [] });
    expect(off).toMatch(/<select name="channel_ids" disabled/);
    expect(off).toContain('Notification channels can be attached once channels exist');
    expect(render({})).toMatch(/<select name="channel_ids" disabled/);
  });

  it('selected channels are checked from the rule, read-only roles cannot change them, and the request carries notify.channel_ids', () => {
    const rule: RuleDto = {
      id: 'r1', project_id: 'p1', service_id: null, name: 'r', description: null, enabled: true, condition_type: 'error_count_threshold', params: { threshold: 7 }, window_seconds: 300,
      eval_interval_seconds: 60, severity: 'high', correlation_scope: 'service', cooldown_seconds: 300, actions: { open_incident: true, notify: { channel_ids: ['c1'] } }, version: 2, environment_ids: [],
    };
    const html = render({ channels, initial: formFromRule(rule), ruleId: 'r1', version: 2 });
    expect(html).toMatch(/name="channel_ids" checked="" value="c1"/);
    expect(html).not.toMatch(/name="channel_ids" checked="" value="c2"/);
    expect(render({ channels, role: 'engineer' })).toMatch(/<fieldset disabled/);
    expect(buildCreateRequest({ ...emptyForm('p1'), name: 'x', channelIds: ['c1'] }).actions).toEqual({ open_incident: true, notify: { channel_ids: ['c1'] } });
    expect(buildCreateRequest({ ...emptyForm('p1'), name: 'x' }).actions).toEqual({ open_incident: true });
    // a rule that only notifies is a valid action set; no action at all is still rejected
    expect(validateForm({ ...emptyForm('p1'), name: 'x', openIncident: false, channelIds: ['c1'] }).map((e) => e.path)).not.toContain('actions');
    expect(validateForm({ ...emptyForm('p1'), name: 'x', openIncident: false }).map((e) => e.path)).toContain('actions');
  });

  it('the picker is a plain controlled checkbox group (names and types only)', () => {
    const html = renderToStaticMarkup(createElement(ChannelPicker, { channels, selected: ['c2'], onChange: () => undefined }));
    expect(html).toMatch(/name="channel_ids" checked="" value="c2"/);
    expect(html).not.toMatch(/https?:\/\//);
  });
});
