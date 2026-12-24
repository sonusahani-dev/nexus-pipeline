import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { DeploymentTable, commitLinkTarget, safeHttpUrl } from '../components/deployment-table';
import { DeploymentFilters } from '../components/deployment-filters';
import { DeploymentImpactPanel } from '../components/deployment-impact';
import { DeploymentDetailView } from '../components/deployment-detail';
import { DeploymentCard } from '../components/deployment-card';
import { ORG_NAV } from '../lib/nav';
import type { DeploymentDetail, DeploymentImpact, DeploymentItem } from '../app/orgs/[orgId]/deployments/api';

const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const NOW = Date.parse('2026-11-18T10:10:00.000Z');
const item = (o: Partial<DeploymentItem> = {}): DeploymentItem => ({
  id: 'd1', projectId: 'p1', environmentId: 'e1', environment: 'production', serviceId: 's1', service: 'payment-service', release: 'v1.5.0', status: 'succeeded', commitSha: 'abcdef1234567',
  repository: 'https://github.com/acme/payments.git', previousRelease: 'v1.4.9', url: 'https://ci.example.com/run/1', occurredAt: '2026-11-18T10:00:00.000Z', receivedAt: '2026-11-18T10:00:01.000Z', flags: [], ...o,
});
const impact = (o: Partial<DeploymentImpact> = {}): DeploymentImpact => ({
  deploymentId: 'd1', windowMinutes: 30, windows: { before: { from: 'B0', to: 'B1' }, after: { from: 'A0', to: 'A1' }, afterComplete: true }, eventsExpired: false, errorBefore: 2, errorAfter: 5, errorAfterOnRelease: 3, errorAfterOnPreviousRelease: 2,
  byService: [{ serviceId: 's1', service: 'payment-service', before: 2, after: 5 }],
  newGroups: [{ id: 'g1', title: 'boom', type: 'TypeError', service: 'payment-service', status: 'unresolved', firstSeenAt: '2026-11-18T10:03:00.000Z', occurrenceCount: 3, regressedAt: null }],
  regressedGroups: [], note: 'Association by time and release, not causation.', ...o,
});

describe('deployments list', () => {
  it('renders time, service, release, status badge, short sha as a commit link, CI link and environment', () => {
    const html = renderToStaticMarkup(createElement(DeploymentTable, { orgId: 'o1', items: [item(), item({ id: 'd2', status: 'failed', service: null, commitSha: null, url: null, previousRelease: null })], now: NOW }));
    expect(html).toContain('10m ago');
    expect(html).toContain('payment-service');
    expect(html).toContain('whole project');
    expect(html).toContain('href="/orgs/o1/deployments/d1"');
    expect(html).toContain('v1.5.0');
    expect(html).toContain('deployment-status-succeeded');
    expect(html).toContain('deployment-status-failed');
    expect(html).toContain('>abcdef1<');
    expect(html).toContain('href="https://github.com/acme/payments/commit/abcdef1234567"');
    expect(html).toContain('href="https://ci.example.com/run/1"');
    expect(html).toContain('from v1.4.9');
  });

  it('empty state explains how deployments are recorded (no record form exists)', () => {
    const html = renderToStaticMarkup(createElement(DeploymentTable, { orgId: 'o', items: [] }));
    expect(html).toContain('/api/v1/ingest/deployments');
    expect(html).not.toMatch(/<form|<button|<input/);
  });

  it('hostile release, service, repository and url are inert text; non-http(s) urls never become an href', () => {
    const html = renderToStaticMarkup(createElement(DeploymentTable, { orgId: 'o', items: [item({ release: XSS, service: XSS, previousRelease: XSS, repository: XSS, url: 'javascript:alert(1)' }), item({ id: 'd3', url: 'data:text/html,<script>alert(1)</script>', repository: 'javascript:alert(1)' })], now: NOW }));
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).not.toMatch(/href="data:/i);
    expect(html).toContain('not an http(s) link');
  });

  it('safeHttpUrl and commitLinkTarget accept only http(s) and hex shas', () => {
    expect(safeHttpUrl('https://a.example/x')).toBe('https://a.example/x');
    expect(safeHttpUrl('HTTP://a.example/x')).toBe('http://a.example/x');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://x/y', '/relative', '', null, undefined, 'https://x/' + 'a'.repeat(3000), 'not a url']) expect(safeHttpUrl(bad as never)).toBeNull();
    expect(commitLinkTarget('https://github.com/acme/x', 'ABCDEF1')).toBe('https://github.com/acme/x/commit/abcdef1');
    expect(commitLinkTarget('https://github.com/acme/x/', 'abcdef1')).toBe('https://github.com/acme/x/commit/abcdef1');
    expect(commitLinkTarget('javascript:alert(1)', 'abcdef1')).toBeNull();
    expect(commitLinkTarget('https://github.com/acme/x', 'not-hex')).toBeNull();
    expect(commitLinkTarget(null, 'abcdef1')).toBeNull();
  });

  it('filters are a plain GET form (no mutation) preselecting the current values', () => {
    const projects = [{ id: 'p1', name: 'Payments', environments: [{ id: 'e1', name: 'production' }, { id: 'e2', name: 'staging' }] }];
    const html = renderToStaticMarkup(createElement(DeploymentFilters, { orgId: 'o1', projects, values: { project: 'p1', environment: 'e2', status: 'failed', release: 'v1' } }));
    expect(html).toContain('method="get"');
    expect(html).toContain('action="/orgs/o1/deployments"');
    expect(html).toMatch(/<option value="failed" selected/);
    expect(html).toMatch(/<option value="e2" selected/);
    expect(html).toContain('value="v1"');
    expect(html).not.toContain('method="post"');
  });
});

describe('deployment detail and impact', () => {
  it('detail shows the facts, linked incidents as links, and no write control', () => {
    const detail: DeploymentDetail = { deployment: item({ flags: ['late'] }), linkedIncidents: [{ id: 'i1', number: 7, title: XSS, status: 'triggered', severity: 'high', reason: 'deployment_window', linkedAt: '2026-11-18T10:05:00.000Z' }] };
    const html = renderToStaticMarkup(createElement(DeploymentDetailView, { orgId: 'o1', detail }));
    expect(html).toContain('v1.5.0');
    expect(html).toContain('href="/orgs/o1/incidents/i1"');
    expect(html).toContain('#7');
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
    expect(html).toContain('late');
    expect(html).not.toMatch(/<form|<button|<input/);
    expect(renderToStaticMarkup(createElement(DeploymentDetailView, { orgId: 'o1', detail: { deployment: item(), linkedIncidents: [] } }))).toContain('No incident is linked');
  });

  it('impact panel shows raw counts, windows, per-service rows, group links, a window selector and the disclaimer', () => {
    const html = renderToStaticMarkup(createElement(DeploymentImpactPanel, { orgId: 'o1', deploymentId: 'd1', impact: impact() }));
    expect(html).toMatch(/not a proven cause/);
    expect(html).toContain('B0 to B1');
    expect(html).toContain('A0 to A1');
    expect(html).toMatch(/<td class="num">2<\/td>/);
    expect(html).toMatch(/<td class="num">5<\/td>/);
    expect(html).toContain('href="/orgs/o1/errors/g1"');
    expect(html).toContain('window_minutes=60');
    expect(html).toContain('<strong>30 min </strong>');
    expect(html).toContain('None in this window.');
  });

  it('expired events show n/a and an explanation; an open after window is announced; hostile group text is inert', () => {
    const html = renderToStaticMarkup(createElement(DeploymentImpactPanel, { orgId: 'o', deploymentId: 'd', impact: impact({ eventsExpired: true, errorBefore: null, errorAfter: null, errorAfterOnRelease: null, errorAfterOnPreviousRelease: null, byService: null,
      windows: { before: { from: 'a', to: 'b' }, after: { from: 'c', to: 'd' }, afterComplete: false }, newGroups: [{ id: 'g', title: XSS, type: XSS, service: XSS, status: 'unresolved', firstSeenAt: 'x', occurrenceCount: 1, regressedAt: null }] }) }));
    expect(html).toContain('n/a');
    expect(html).toContain('30 day retention');
    expect(html).toContain('still open');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });

  it('the incident deployment card words the association honestly and renders nothing without suspects', () => {
    expect(renderToStaticMarkup(createElement(DeploymentCard, { orgId: 'o', suspects: [] }))).toBe('');
    const html = renderToStaticMarkup(createElement(DeploymentCard, { orgId: 'o1', suspects: [{ deploymentId: 'd1', release: XSS, status: 'failed', serviceName: null, occurredAt: 'x', minutesBefore: 12, reasons: ['deployed_before_signal', 'deployment_failed', 'unknown_reason'] }] }));
    expect(html).toContain('deployed 12 minutes before the first signal');
    expect(html).toContain('not a proven cause');
    expect(html).toContain('the deployment failed');
    expect(html).not.toContain('<img');
  });
});

describe('navigation', () => {
  it('the deployments entry is enabled for deployment.read', () => {
    expect(ORG_NAV.find((n) => n.href === 'deployments')).toMatchObject({ enabled: true, permission: 'deployment.read' });
  });
});
