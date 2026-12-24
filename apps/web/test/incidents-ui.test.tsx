import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { IncidentControls, TransitionDialog, type IncidentControlActions } from '../components/incident-controls';
import { IncidentComments, type CommentActions } from '../components/incident-comments';
import { IncidentLinks, IncidentTimeline, describeEvent } from '../components/incident-timeline';
import { IncidentRows } from '../components/incident-table';
import { IncidentSummaryBar } from '../components/incident-summary';
import { INCIDENT_STATUSES, TRANSITIONS } from '../lib/incidents';
import { ORG_NAV } from '../lib/nav';
import {
  absoluteTime, assignableMembers, buildListQuery, buildTransitionBody, canDeleteComment, canEditComment, commentText, describeIncidentError, offeredTransitions, parseFilters, validateTransition,
} from '../app/orgs/[orgId]/incidents/logic';
import type { IncidentComment, IncidentListItem } from '../app/orgs/[orgId]/incidents/api';

const noop = async () => ({});
const actions: IncidentControlActions = { transition: noop, assign: noop, setSeverity: noop, suppress: noop, unsuppress: noop };
const cActions: CommentActions = { add: noop, edit: noop, remove: noop };
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const controls = (role: 'viewer' | 'engineer' | 'admin' | 'owner', status: 'triggered' | 'resolved' | 'postmortem' = 'triggered', suppressed = false) =>
  renderToStaticMarkup(<IncidentControls role={role} status={status} severity="high" version={3} assigneeId={null} suppressed={suppressed} suppressedUntil={null} members={[{ userId: 'u1', name: 'Eve', email: 'e@x' }]} actions={actions} />);
const comment = (over: Partial<IncidentComment> = {}): IncidentComment => ({ id: 'c1', author_id: 'u1', author_name: 'Eve', body: 'hello', deleted: false, created_at: '2026-01-01T00:00:00.000Z', edited_at: null, ...over });
const item = (over: Partial<IncidentListItem> = {}): IncidentListItem => ({
  id: 'i1', number: 7, title: 'DB down', status: 'triggered', severity: 'critical', project_id: 'p1', environment_id: 'e1', service_id: null, assignee_user_id: null,
  opened_at: '2026-01-01T00:00:00.000Z', last_signal_at: null, resolved_at: null, reopened_count: 0, suppressed: false, links_count: 0, ...over,
});

describe('transition buttons by status and role', () => {
  it('offers exactly the shared TRANSITIONS targets to engineers, for every status', () => {
    for (const s of INCIDENT_STATUSES) expect(offeredTransitions(s, 'engineer')).toEqual([...TRANSITIONS[s]]);
  });
  it('viewers are offered nothing; terminal postmortem offers nothing to anyone', () => {
    for (const s of INCIDENT_STATUSES) expect(offeredTransitions(s, 'viewer')).toEqual([]);
    expect(offeredTransitions('postmortem', 'owner')).toEqual([]);
  });
  it('renders the buttons of triggered (investigating, resolved) and of resolved (postmortem, Reopen)', () => {
    const t = controls('engineer', 'triggered');
    expect(t).toContain('Mark investigating');
    expect(t).toContain('>Resolve<');
    expect(t).not.toContain('Mark identified');
    const r = controls('admin', 'resolved');
    expect(r).toContain('Reopen');
    expect(r).toContain('Write postmortem');
    expect(controls('engineer', 'postmortem')).toContain('terminal');
  });
  it('viewer sees a read-only notice and no mutating control', () => {
    const html = controls('viewer');
    expect(html).toContain('Read-only');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<select');
  });
  it('engineer gets assignee picker (members), severity select and suppression form; suppressed shows removal instead', () => {
    const html = controls('engineer');
    expect(html).toContain('Eve');
    expect(html).toContain('Suppress notifications for');
    expect(controls('engineer', 'triggered', true)).toContain('Remove suppression');
  });
  it('assignee picker only lists members with incident.manage', () => {
    expect(assignableMembers([{ role: 'viewer' as const }, { role: 'engineer' as const }, { role: 'owner' as const }]).map((m) => m.role)).toEqual(['engineer', 'owner']);
  });
});

describe('resolve dialog', () => {
  it('requires a resolution type, then a note; postmortem needs text', () => {
    expect(validateTransition({ to: 'resolved' })).toBe('Choose a resolution type.');
    expect(validateTransition({ to: 'resolved', resolutionType: 'fixed', resolutionNote: '  ' })).toBe('Add a resolution note.');
    expect(validateTransition({ to: 'resolved', resolutionType: 'fixed', resolutionNote: 'rolled back' })).toBeNull();
    expect(validateTransition({ to: 'postmortem' })).toBe('Write the postmortem text.');
    expect(validateTransition({ to: 'investigating' })).toBeNull();
  });
  it('the dialog markup has the type select (required) and all five resolution types', () => {
    const html = renderToStaticMarkup(<TransitionDialog to="resolved" onSubmit={() => undefined} onCancel={() => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toMatch(/<select[^>]*required/);
    for (const r of ['fixed', 'mitigated', 'false_positive', 'duplicate', 'no_action']) expect(html).toContain(`>${r}<`);
  });
  it('request body carries expected_version and only the fields of the target', () => {
    expect(buildTransitionBody({ to: 'resolved', resolutionType: 'fixed', resolutionNote: ' ok ' }, 4)).toEqual({ to: 'resolved', expected_version: 4, resolution_type: 'fixed', resolution_note: 'ok' });
    expect(buildTransitionBody({ to: 'investigating', resolutionType: 'fixed' }, 4)).toEqual({ to: 'investigating', expected_version: 4 });
    expect(buildTransitionBody({ to: 'postmortem', postmortem: 'text' }, 2)).toEqual({ to: 'postmortem', expected_version: 2, postmortem: 'text' });
  });
});

describe('comment rules', () => {
  const own = { author_id: 'u1', deleted: false };
  const other = { author_id: 'u2', deleted: false };
  it('edit is author-only (even moderators cannot edit others); viewers cannot edit', () => {
    expect(canEditComment(own, 'u1', 'engineer')).toBe(true);
    expect(canEditComment(other, 'u1', 'engineer')).toBe(false);
    expect(canEditComment(other, 'u1', 'owner')).toBe(false);
    expect(canEditComment(own, 'u1', 'viewer')).toBe(false);
    expect(canEditComment({ author_id: 'u1', deleted: true }, 'u1', 'engineer')).toBe(false);
  });
  it('delete: own for engineer+, others only with incident.moderate (admin, owner)', () => {
    expect(canDeleteComment(own, 'u1', 'engineer')).toBe(true);
    expect(canDeleteComment(other, 'u1', 'engineer')).toBe(false);
    expect(canDeleteComment(other, 'u1', 'admin')).toBe(true);
    expect(canDeleteComment(other, 'u1', 'owner')).toBe(true);
    expect(canDeleteComment(other, 'u1', 'viewer')).toBe(false);
    expect(canDeleteComment({ author_id: 'u2', deleted: true }, 'u1', 'admin')).toBe(false);
  });
  it('rendering: engineer sees Edit/Delete on own only; admin sees Delete on others; tombstone shows [deleted]', () => {
    const list = [comment(), comment({ id: 'c2', author_id: 'u2', author_name: 'Bob', body: 'bob says' })];
    const eng = renderToStaticMarkup(<IncidentComments comments={list} role="engineer" userId="u1" actions={cActions} />);
    expect(eng.match(/>Edit</g)).toHaveLength(1);
    expect(eng.match(/>Delete</g)).toHaveLength(1);
    const adm = renderToStaticMarkup(<IncidentComments comments={list} role="admin" userId="u3" actions={cActions} />);
    expect(adm).not.toContain('>Edit<');
    expect(adm.match(/>Delete</g)).toHaveLength(2);
    const dead = renderToStaticMarkup(<IncidentComments comments={[comment({ deleted: true, body: '' })]} role="admin" userId="u3" actions={cActions} />);
    expect(dead).toContain('[deleted]');
    expect(dead).not.toContain('>Delete<');
    expect(commentText({ body: 'x', deleted: true })).toBe('[deleted]');
  });
  it('viewer is read-only: no composer, no buttons', () => {
    const html = renderToStaticMarkup(<IncidentComments comments={[comment()]} role="viewer" userId="u1" actions={cActions} />);
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('<button');
    expect(html).toContain('hello');
  });
});

describe('version conflict and error mapping', () => {
  it('409 version_conflict becomes a reload prompt', () => {
    const e = describeIncidentError({ status: 409, code: 'version_conflict', message: 'raw' });
    expect(e.conflict).toBe(true);
    expect(e.error).toMatch(/Reload/);
  });
  it('other errors show the API detail; invalid_transition is not a conflict', () => {
    expect(describeIncidentError({ status: 409, code: 'invalid_transition', message: 'cannot change status from triggered to postmortem' })).toEqual({ error: 'cannot change status from triggered to postmortem', code: 'invalid_transition' });
    expect(describeIncidentError({ status: 422, code: 'resolution_required', message: 'resolving requires x' }).error).toBe('resolving requires x');
    expect(describeIncidentError({ status: 403, message: 'x' }).error).toMatch(/permission/);
    expect(describeIncidentError({ status: 404, message: 'x' }).error).toMatch(/no longer exists/);
  });
});

describe('text-node-only rendering of hostile content', () => {
  it('list titles, timeline data, links, comments and summary are escaped', () => {
    const rows = renderToStaticMarkup(<IncidentRows orgId="o" items={[item({ title: HOSTILE })]} projectNames={{}} envNames={{}} memberNames={{}} />);
    expect(rows).not.toContain('<script>');
    expect(rows).not.toContain('<img');
    expect(rows).toContain('&lt;script&gt;');
    const tl = renderToStaticMarkup(<IncidentTimeline events={[{ id: 'e', occurred_at: '2026-01-01T00:00:00.000Z', actor_type: 'user', actor_id: null, actor_name: HOSTILE, kind: 'title_changed', data: { to: HOSTILE } }]} />);
    expect(tl).not.toContain('<script>');
    expect(tl).not.toContain('<img');
    const lk = renderToStaticMarkup(<IncidentLinks orgId="o" links={[{ id: 'l', kind: 'error_group', ref_id: 'g1', ref_text: HOSTILE, reason: HOSTILE, correlator: null, added_by_type: 'rule', added_at: '2026-01-01T00:00:00.000Z', removed_at: null }]} />);
    expect(lk).not.toContain('<script>');
    expect(lk).toContain('/orgs/o/errors/g1');
    const cm = renderToStaticMarkup(<IncidentComments comments={[comment({ body: HOSTILE, author_name: HOSTILE })]} role="engineer" userId="u1" actions={cActions} />);
    expect(cm).not.toContain('<script>');
    expect(cm).not.toContain('<img');
    expect(cm).toContain('&lt;script&gt;');
  });
});

describe('list rows, summary, timeline text and nav', () => {
  it('rows show number, badges, reopened and suppressed tags, relative and absolute time', () => {
    const html = renderToStaticMarkup(<IncidentRows orgId="o" now={Date.parse('2026-01-01T01:00:00Z')} items={[item({ reopened_count: 2, suppressed: true, assignee_user_id: 'u1' })]} projectNames={{ p1: 'Shop' }} envNames={{ e1: 'prod' }} memberNames={{ u1: 'Eve' }} />);
    expect(html).toContain('reopened x2');
    expect(html).toContain('suppressed');
    expect(html).toContain('1h ago');
    expect(html).toContain('2026-01-01 00:00:00Z');
    expect(html).toContain('Shop / prod');
    expect(html).toContain('Eve');
    expect(html).toContain('/orgs/o/incidents/i1');
  });
  it('empty list state', () => { expect(renderToStaticMarkup(<IncidentRows orgId="o" items={[]} projectNames={{}} envNames={{}} memberNames={{}} />)).toContain('No incidents match'); });
  it('summary counts', () => {
    const html = renderToStaticMarkup(<IncidentSummaryBar summary={{ open_by_severity: { critical: 2, high: 1, medium: 0, low: 0 }, open_by_status: { triggered: 3 }, open_by_service: [] }} />);
    expect(html).toContain('critical: 2');
    expect(html).toContain('triggered: 3');
    expect(html).toContain('investigating: 0');
  });
  it('timeline groups by day with actor chips and human text', () => {
    const html = renderToStaticMarkup(<IncidentTimeline events={[
      { id: '1', occurred_at: '2026-01-01T10:00:00.000Z', actor_type: 'rule', actor_id: null, kind: 'created', data: {} },
      { id: '2', occurred_at: '2026-01-02T10:00:00.000Z', actor_type: 'user', actor_id: 'u', actor_name: 'Eve', kind: 'status_changed', data: { from: 'triggered', to: 'resolved', resolution_type: 'fixed' } },
    ]} />);
    expect(html).toContain('<h3>2026-01-01</h3>');
    expect(html).toContain('<h3>2026-01-02</h3>');
    expect(html).toContain('Rule');
    expect(html).toContain('Status changed from triggered to resolved (fixed)');
    expect(describeEvent({ kind: 'comment_deleted', data: { by_moderator: true } })).toContain('moderator');
    expect(absoluteTime(null)).toBe('');
  });
  it('nav entry for incidents is enabled and gated by incident.read', () => {
    const n = ORG_NAV.find((x) => x.href === 'incidents')!;
    expect(n.enabled).toBe(true);
    expect(n.permission).toBe('incident.read');
  });
});

describe('list filter query building', () => {
  it('builds a stable query from filters, with limit and cursor', () => {
    expect(buildListQuery({ status: ['triggered', 'investigating'], severity: ['critical'], environment_id: 'e1', assignee: 'me', q: 'db #3', sort: 'severity' }, { limit: 25, cursor: 'abc' }))
      .toBe('status=triggered%2Cinvestigating&severity=critical&environment_id=e1&assignee=me&q=db+%233&sort=severity&limit=25&cursor=abc');
    expect(buildListQuery({})).toBe('');
  });
  it('parseFilters drops unknown statuses/severities and blanks, keeps known', () => {
    expect(parseFilters({ status: 'triggered,bogus', severity: ['high', 'nope'], q: '  ', assignee: 'unassigned', sort: 'weird' })).toEqual({ status: ['triggered'], severity: ['high'], assignee: 'unassigned' });
    expect(parseFilters({ sort: 'severity', service_id: 's1' })).toEqual({ service_id: 's1', sort: 'severity' });
  });
});
