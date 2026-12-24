// Incident evidence UI (link reasons and evidence text, deployment cards, suggestions, attach/remove controls by role) and the release fields of the errors UI.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { IncidentEvidence, type EvidenceActions } from '../components/incident-evidence';
import { ErrorsTable } from '../components/errors-table';
import { ErrorDetailView } from '../components/error-detail';
import { deploymentLinkView, evidenceText, reasonLabel } from '../app/orgs/[orgId]/incidents/evidence';
import type { IncidentLink, RelatedCandidate } from '../app/orgs/[orgId]/incidents/api';
import type { ErrorDetail, ErrorGroup } from '../lib/api';

const noop = async () => ({});
const actions: EvidenceActions = { attach: noop, remove: noop };
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const link = (over: Partial<IncidentLink> = {}): IncidentLink => ({
  id: 'l1', kind: 'error_group', ref_id: 'g1', ref_text: 'TimeoutError', reason: 'same_trace', correlator: 'same_trace', correlator_version: 1,
  evidence: { trace_id: 'a'.repeat(32), max_gap_seconds: 42 }, added_by_type: 'system', added_at: '2026-01-01T00:00:00.000Z', removed_at: null, ...over,
});
const depLink = (over: Partial<IncidentLink> = {}): IncidentLink => link({
  id: 'l2', kind: 'deployment', ref_id: 'dep-1', ref_text: null, reason: 'deployment_window', correlator: 'deployment_window',
  evidence: { deployment_id: 'dep-1', release: 'v1.2.3', status: 'failed', service_id: 'svc', deployed_at: '2026-01-01T00:00:00.000Z', incident_opened_at: '2026-01-01T00:20:00.000Z', delta_seconds: 1200 }, ...over,
});
const cand = (over: Partial<RelatedCandidate['group']> = {}): RelatedCandidate => ({
  group: { id: 'g9', type: 'DbError', title: 'pool exhausted', status: 'unresolved', service_id: 's', service_name: 'db', first_seen_at: '2026-01-01T00:00:10.000Z', last_seen_at: '2026-01-01T00:01:00.000Z', occurrence_count: 4, ...over },
  onset_delta_seconds: 10, reason: 'same_onset',
});
const view = (role: 'viewer' | 'engineer', links: IncidentLink[], candidates: RelatedCandidate[] = []) =>
  renderToStaticMarkup(<IncidentEvidence orgId="o" role={role} version={7} links={links} candidates={candidates} actions={actions} />);

describe('evidence text', () => {
  it('explains each correlator from its evidence, with the version', () => {
    expect(evidenceText({ reason: 'same_trace', evidence: { trace_id: 'abc', max_gap_seconds: 42 } })).toContain('Shares trace abc');
    expect(evidenceText({ reason: 'same_trace', evidence: { trace_id: 'abc', max_gap_seconds: 42 } })).toContain('42 s');
    expect(evidenceText({ reason: 'dependency', evidence: { edge_source: 'declared', direction: 'depends_on', gap_seconds: 300 } })).toMatch(/declared.*anchor service depends on this service.*5 min/);
    expect(evidenceText({ reason: 'deployment_window', evidence: { delta_seconds: 1200 } })).toContain('Deployed 20 min before');
    expect(evidenceText({ reason: 'manual', evidence: { note: 'seen together' } })).toBe('Attached by a person: seen together');
    expect(evidenceText({ reason: 'weird_new_reason', evidence: null })).toBe('weird new reason');
    expect(evidenceText({ reason: null, evidence: undefined })).toBe('no reason recorded');
    expect(reasonLabel('same_trace')).toBe('shares a trace');
  });

  it('a link row shows reason, correlator version and evidence text', () => {
    const html = view('viewer', [link()]);
    expect(html).toContain('shares a trace');
    expect(html).toContain('same_trace v1');
    expect(html).toContain('Shares trace ' + 'a'.repeat(32));
    expect(html).toContain('/orgs/o/errors/g1');
  });
});

describe('deployment links', () => {
  it('render as DeploymentCard with a link to the deployment page, the status and minutes before', () => {
    const html = view('viewer', [depLink()]);
    expect(html).toContain('aria-label="Recent deployments"');
    expect(html).toContain('href="/orgs/o/deployments/dep-1"');
    expect(html).toContain('v1.2.3');
    expect(html).toContain('deployed 20 minutes before the first signal');
    expect(html).toContain('the deployment failed');
    expect(html).toContain('Linked deployment');
    expect(deploymentLinkView(depLink({ ref_id: null, evidence: {} }))).toBeNull();
    expect(deploymentLinkView(depLink({ evidence: { deployment_id: 'd', release: 'r', status: 'succeeded', delta_seconds: -5 } }))).toMatchObject({ minutesBefore: 0, serviceName: null });
  });
});

describe('suggestions, attach and remove by role', () => {
  it('lists Possibly related read-only for a viewer: no Attach, no Remove, no manual form', () => {
    const html = view('viewer', [link()], [cand()]);
    expect(html).toContain('Possibly related');
    expect(html).toContain('pool exhausted');
    expect(html).toContain('/orgs/o/errors/g9');
    expect(html).toContain('10 s after the incident began');
    expect(html).not.toContain('Attach');
    expect(html).not.toContain('Remove link');
    expect(html).not.toContain('<form');
  });

  it('shows Attach per suggestion, Remove per link and the manual attach form for incident.manage', () => {
    const html = view('engineer', [link(), depLink()], [cand(), cand({ id: 'g10' })]);
    expect((html.match(/>Attach</g) ?? []).length).toBe(3);
    expect((html.match(/Remove link/g) ?? []).length).toBe(2);
    expect(html).toContain('Attach an error group by id');
  });

  it('removed links are not listed; empty states render', () => {
    expect(view('viewer', [link({ removed_at: '2026-01-02T00:00:00.000Z' })])).toContain('No linked evidence.');
    expect(view('viewer', [])).toContain('No suggestions.');
  });

  it('hostile text from the API is inert everywhere', () => {
    const html = view('engineer', [link({ ref_text: HOSTILE, reason: HOSTILE, evidence: { note: HOSTILE } }), depLink({ evidence: { release: HOSTILE, status: HOSTILE, deployment_id: 'd' } })], [cand({ title: HOSTILE, type: HOSTILE, service_name: HOSTILE })]);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });
});

const group = (over: Partial<ErrorGroup> = {}): ErrorGroup => ({
  id: 'g1', title: 'boom', type: 'TypeError', culprit: null, status: 'unresolved', service: 'api', environment: 'production',
  firstSeenAt: '2026-11-17T11:00:00Z', lastSeenAt: '2026-11-17T11:59:00Z', occurrenceCount: 3, fingerprint: 'f', fpVersion: 'v1', ...over,
});

describe('errors UI shows releases', () => {
  const NOW = Date.parse('2026-11-17T12:00:00Z');
  it('the list has a First seen in column with the release, or unknown; payloads without the fields still render', () => {
    const html = renderToStaticMarkup(<ErrorsTable orgId="o" items={[group({ firstSeenRelease: 'v1.4.2', lastSeenRelease: 'v1.5.0' }), group({ id: 'g2', firstSeenRelease: null }), group({ id: 'g3' })]} now={NOW} />);
    expect(html).toContain('First seen in');
    expect(html).toContain('v1.4.2');
    expect(html).toContain('latest release v1.5.0');
    expect((html.match(/unknown/g) ?? []).length).toBe(2);
  });

  it('the detail shows first seen in release and the latest release when it differs; hostile release is inert', () => {
    const detail = (g: ErrorGroup): ErrorDetail => ({ group: g, events: [] } as unknown as ErrorDetail);
    const html = renderToStaticMarkup(<ErrorDetailView detail={detail(group({ firstSeenRelease: 'v1', lastSeenRelease: 'v2' }))} now={NOW} />);
    expect(html).toContain('First seen in release');
    expect(html).toMatch(/v1<\/span>.*latest release <span class="pill">v2/);
    expect(renderToStaticMarkup(<ErrorDetailView detail={detail(group({ firstSeenRelease: 'v1', lastSeenRelease: 'v1' }))} now={NOW} />)).not.toContain('latest release');
    expect(renderToStaticMarkup(<ErrorDetailView detail={detail(group())} now={NOW} />)).toContain('First seen in release unknown');
    const x = renderToStaticMarkup(<ErrorDetailView detail={detail(group({ firstSeenRelease: HOSTILE }))} now={NOW} />);
    expect(x).not.toContain('<script>');
    expect(x).not.toContain('<img');
  });
});
