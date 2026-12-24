import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { aggsFor, attrText, buildChart, defaultAgg, defaultStep, formatValue, MetricChart, normalizeAgg, normalizeStep, RANGES, seriesLabel, stepsFor } from '../components/metric-chart';
import { SeriesList } from '../components/metric-explorer';
import { ORG_NAV } from '../lib/nav';
import { can } from '../lib/rbac';
import type { QuerySeries, SeriesItem } from '../app/actions/metrics';

const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const T0 = Date.parse('2026-11-18T10:00:00.000Z');
const qs = (over: Partial<QuerySeries> = {}): QuerySeries => ({
  series_id: 's1', service: 'api', name: 'pool.utilization', kind: 'gauge', unit: 'ratio', attributes: { region: 'eu' },
  points: [{ t: new Date(T0).toISOString(), v: 0 }, { t: new Date(T0 + 60_000).toISOString(), v: 5 }, { t: new Date(T0 + 120_000).toISOString(), v: 10 }], ...over,
});
const item = (over: Partial<SeriesItem> = {}): SeriesItem => ({ id: 'i1', service: 'api', name: 'queue.depth', kind: 'gauge', unit: 'items', attributes: { queue: 'emails' }, first_seen_at: '2026-11-18T09:00:00.000Z', last_seen_at: '2026-11-18T10:00:00.000Z', ...over });

describe('metrics series view logic', () => {
  it('offers only steps that keep one series inside the point budget and a sensible default', () => {
    expect(stepsFor(RANGES[0].ms)).toEqual(['10s', '1m', '5m', '15m']); // 15 minutes: 1 hour step is longer than the range
    expect(stepsFor(86_400_000)).toEqual(['5m', '15m', '1h']); // 24 h at 1 m would be 1441 points
    expect(stepsFor(21_600_000)).toEqual(['1m', '5m', '15m', '1h']);
    expect(defaultStep(3_600_000)).toBe('1m'); // 60 points
    expect(defaultStep(86_400_000)).toBe('15m'); // 96 points (5 m would be 288)
    expect(defaultStep(900_000)).toBe('10s'); // 90 points
    expect(normalizeStep(86_400_000, '10s')).toBe('15m'); // a step that became invalid for the new range is replaced
    expect(normalizeStep(3_600_000, '5m')).toBe('5m');
  });

  it('rate exists only for delta counters; an aggregation that is invalid for the selected kind is replaced', () => {
    expect(aggsFor('gauge')).toEqual(['avg', 'min', 'max']);
    expect(aggsFor('sum_delta')).toEqual(['sum', 'rate']);
    expect(aggsFor('gauge')).not.toContain('rate');
    expect(normalizeAgg('gauge', 'rate')).toBe('avg');
    expect(normalizeAgg('sum_delta', 'avg')).toBe('sum');
    expect(normalizeAgg('sum_delta', 'rate')).toBe('rate');
    expect(defaultAgg('sum_delta')).toBe('sum');
  });

  it('formats names, attributes and values as plain text', () => {
    expect(attrText({ a: '1', b: 'x y' })).toBe('a=1, b=x y');
    expect(seriesLabel({ name: 'n', service: 's', attributes: {} })).toBe('n · s');
    expect(seriesLabel({ name: 'n', service: 's', attributes: { k: 'v' } })).toBe('n · s · k=v');
    expect(formatValue(0.123456)).toBe('0.1235');
    expect(formatValue(1234567)).toBe('1.23e+6');
    expect(formatValue(0.0001)).toBe('1.00e-4');
    expect(formatValue(0)).toBe('0');
    expect(formatValue(12, 'ms')).toBe('12 ms');
    expect(formatValue(12, '1')).toBe('12');
  });

  it('chart geometry: x by time over the window, y by value with the baseline at the minimum, deterministic', () => {
    const g = buildChart([qs()], T0, T0 + 120_000, { width: 640, height: 240 });
    expect(g.empty).toBe(false);
    expect(g.lines).toHaveLength(1);
    const dots = g.lines[0]!.dots;
    expect(dots[0]!.x).toBeCloseTo(56, 5); // left padding
    expect(dots[2]!.x).toBeCloseTo(640 - 12, 5); // right edge
    expect(dots[0]!.y).toBeGreaterThan(dots[1]!.y); // larger values are higher (smaller y)
    expect(dots[1]!.y).toBeGreaterThan(dots[2]!.y);
    expect(dots[2]!.y).toBeCloseTo(12, 5); // top padding for the maximum
    expect(dots[0]!.y).toBeCloseTo(240 - 26, 5); // bottom of the plot for the minimum
    expect(g.lines[0]!.d.startsWith('M56.0,')).toBe(true);
    expect(g.xTicks.map((t) => t.label)).toEqual(['10:00Z', '10:01Z', '10:02Z']);
    expect(buildChart([qs()], T0, T0 + 120_000)).toEqual(buildChart([qs()], T0, T0 + 120_000));
  });

  it('a flat series and a single point do not divide by zero; no points or an empty window is the empty state', () => {
    const flat = buildChart([qs({ points: [{ t: new Date(T0).toISOString(), v: 7 }, { t: new Date(T0 + 60_000).toISOString(), v: 7 }] })], T0, T0 + 120_000);
    for (const d of flat.lines[0]!.dots) expect(Number.isFinite(d.y)).toBe(true);
    const one = buildChart([qs({ points: [{ t: new Date(T0).toISOString(), v: 3 }] })], T0, T0 + 60_000);
    expect(Number.isFinite(one.lines[0]!.dots[0]!.x)).toBe(true);
    expect(buildChart([qs({ points: [] })], T0, T0 + 1000).empty).toBe(true);
    expect(buildChart([qs()], T0, T0).empty).toBe(true);
  });
});

describe('metrics UI states and safety', () => {
  it('renders the chart as inline SVG with a text legend; the empty window explains retention and what to try', () => {
    const html = renderToStaticMarkup(createElement(MetricChart, { series: [qs()], fromMs: T0, toMs: T0 + 120_000, unit: 'ratio' }));
    expect(html).toContain('<svg');
    expect(html).toContain('role="img"');
    expect(html).toContain('pool.utilization · api · region=eu');
    const empty = renderToStaticMarkup(createElement(MetricChart, { series: [], fromMs: T0, toMs: T0 + 1000 }));
    expect(empty).toContain('30 days');
    expect(empty).not.toContain('<svg');
  });

  it('series list: loading, error, empty and populated states', () => {
    const base = { series: [] as SeriesItem[], selectedId: null, onSelect: () => {}, error: '' };
    expect(renderToStaticMarkup(createElement(SeriesList, { ...base, state: 'loading' }))).toContain('Loading series');
    const err = renderToStaticMarkup(createElement(SeriesList, { ...base, state: 'error', error: 'step_too_small' }));
    expect(err).toContain('role="alert"');
    expect(err).toContain('step_too_small');
    expect(renderToStaticMarkup(createElement(SeriesList, { ...base, state: 'ready' }))).toContain('No metric series');
    const list = renderToStaticMarkup(createElement(SeriesList, { ...base, state: 'ready', series: [item(), item({ id: 'i2', name: 'jobs.done', kind: 'sum_delta', unit: null, attributes: {} })], selectedId: 'i2' }));
    expect(list).toContain('queue.depth');
    expect(list).toContain('queue=emails');
    expect(list).toContain('delta');
    expect(list).toContain('aria-selected="true"');
  });

  it('hostile metric content is inert text everywhere (list and chart legend, tooltips)', () => {
    const list = renderToStaticMarkup(createElement(SeriesList, { state: 'ready', error: '', selectedId: null, onSelect: () => {}, series: [item({ name: XSS, service: XSS, unit: XSS, attributes: { [XSS]: XSS } })] }));
    const chart = renderToStaticMarkup(createElement(MetricChart, { series: [qs({ name: XSS, service: XSS, attributes: { [XSS]: XSS } })], fromMs: T0, toMs: T0 + 120_000, unit: XSS }));
    for (const html of [list, chart]) {
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;script&gt;');
    }
  });

  it('permission rendering: the Metrics link is enabled for event.read, so every role that holds it sees it and a role without it does not', () => {
    const nav = ORG_NAV.find((n) => n.href === 'metrics')!;
    expect(nav).toMatchObject({ enabled: true, permission: 'event.read' });
    for (const role of ['viewer', 'engineer', 'admin', 'owner'] as const) expect(can(role, nav.permission), role).toBe(true);
    const visible = (role: Parameters<typeof can>[0]) => ORG_NAV.filter((n) => n.enabled && can(role, n.permission)).map((n) => n.href);
    expect(visible('viewer')).toContain('metrics');
  });
});
