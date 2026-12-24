import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { ErrorsTable } from '../components/errors-table';
import { ErrorDetailView } from '../components/error-detail';
import { frameLine, timeAgo } from '../lib/format';
import type { ErrorDetail, ErrorGroup } from '../lib/api';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const group = (over: Partial<ErrorGroup> = {}): ErrorGroup => ({
  id: 'g1', title: 'boom', type: 'TypeError', culprit: 'src/a.ts in run', status: 'unresolved', service: 'api', environment: 'production',
  firstSeenAt: '2026-11-17T11:00:00Z', lastSeenAt: '2026-11-17T11:59:00Z', occurrenceCount: 3, fingerprint: 'f', fpVersion: 'v1', ...over,
});
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';

describe('dashboard rendering (server-side HTML)', () => {
  it('list contains the data in the HTML itself, with counts and links to the detail page', () => {
    const html = renderToStaticMarkup(createElement(ErrorsTable, { orgId: 'org1', items: [group()], now: NOW }));
    expect(html).toContain('TypeError');
    expect(html).toContain('/orgs/org1/errors/g1');
    expect(html).toContain('1m ago');
    expect(html).toContain('>3<');
  });

  it('empty state is explicit', () => {
    expect(renderToStaticMarkup(createElement(ErrorsTable, { orgId: 'o', items: [] }))).toContain('No errors yet');
  });

  it('hostile telemetry is rendered as inert text: no element injection from title, message, frames or attributes', () => {
    const detail: ErrorDetail = {
      group: group({ title: XSS, type: XSS, culprit: XSS }),
      events: [{ id: 'e1', eventId: 'x', occurredAt: '2026-11-17T11:59:00Z', severity: 'error', type: XSS, message: XSS, handled: false, release: XSS,
        frames: [{ function: XSS, filename: XSS, lineno: 1, in_app: true }], attributes: { [XSS]: XSS, n: { nested: XSS } }, flags: [] }],
    };
    const html = renderToStaticMarkup(createElement(ErrorDetailView, { detail, now: NOW }));
    const list = renderToStaticMarkup(createElement(ErrorsTable, { orgId: 'o', items: [detail.group], now: NOW }));
    for (const out of [html, list]) {
      expect(out).not.toContain('<script');
      expect(out).not.toContain('<img');
      expect(out).toContain('&lt;script&gt;');
    }
  });

  it('formatting helpers', () => {
    expect(frameLine({ function: 'f', filename: 'a.ts', lineno: 3, colno: 4 })).toBe('f  a.ts:3:4');
    expect(frameLine({})).toBe('<anonymous>  ?');
    expect(timeAgo('2026-11-17T11:59:59Z', NOW)).toBe('1s ago');
    expect(timeAgo('2026-11-15T12:00:00Z', NOW)).toBe('2d ago');
  });
});

describe('auth forms render', () => {
  it('ActionForm renders fields, submit label and no token material', async () => {
    const { ActionForm } = await import('../components/action-form');
    const html = renderToStaticMarkup(createElement(ActionForm, { action: async () => ({}), submit: 'Sign in' }, createElement('input', { name: 'email' })));
    expect(html).toContain('name="email"');
    expect(html).toContain('Sign in');
    expect(html).not.toContain('csrf');
  });
});
