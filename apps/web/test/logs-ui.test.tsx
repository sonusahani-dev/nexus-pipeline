import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { LogTable } from '../components/log-table';
import { LogQueryBar, composeQuery } from '../components/log-query-bar';
import { ORG_NAV } from '../lib/nav';
import type { LogItem } from '../app/actions/logs';

const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const item = (o: Partial<LogItem> = {}): LogItem => ({ id: 'l1', occurred_at: '2026-11-18T10:00:00.000Z', received_at: '2026-11-18T10:00:01.000Z', severity: 'error', service: 'api', message: 'boom', message_truncated: false, body: null, body_truncated: false, logger: null, trace_id: 'abcdef0123456789abcdef0123456789', span_id: null, release: null, attributes: {}, flags: [], ...o });

describe('logs UI', () => {
  it('renders rows, UTC and local time, level badge and a trace link; empty state explains retention', () => {
    const html = renderToStaticMarkup(createElement(LogTable, { orgId: 'o1', project: 'p1', environment: 'e1', items: [item()], local: () => 'LOCAL-T' }));
    expect(html).toContain('2026-11-18T10:00:00.000Z');
    expect(html).toContain('LOCAL-T');
    expect(html).toContain('level-error');
    expect(html).toContain('q=trace_id%3Aabcdef0123456789abcdef0123456789');
    expect(renderToStaticMarkup(createElement(LogTable, { orgId: 'o', project: 'p', environment: 'e', items: [] }))).toContain('7 days');
  });

  it('hostile log content is inert text everywhere, including the expanded body and attributes', () => {
    const it = item({ message: XSS, service: XSS, body: { [XSS]: XSS }, attributes: { [XSS]: XSS }, logger: XSS });
    const html = renderToStaticMarkup(createElement(LogTable, { orgId: 'o', project: 'p', environment: 'e', items: [it], expanded: { l1: it } }));
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('text search input is disabled with a note; composeQuery quotes and combines chips and service', () => {
    const html = renderToStaticMarkup(createElement(LogQueryBar, { q: '', onQ: () => {}, levels: ['warn'], onLevels: () => {}, service: '', onService: () => {}, services: ['api'], error: 'unknown field (position 0)', onSubmit: () => {} }));
    expect(html).toMatch(/name="text"[^>]*disabled|disabled[^>]*name="text"/);
    expect(html).toContain('not available');
    expect(html).toContain('unknown field (position 0)');
    expect(composeQuery({ q: 'attr.a:1', levels: ['warn', 'error'], service: 'my "svc"' })).toBe('attr.a:1 level:warn,error service:"my \\"svc\\""');
  });

  it('logs navigation entry is enabled for event.read', () => {
    expect(ORG_NAV.find((n) => n.href === 'logs')).toMatchObject({ enabled: true, permission: 'event.read' });
  });
});
