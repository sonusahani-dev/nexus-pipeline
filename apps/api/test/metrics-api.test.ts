// Task 3.15: metric writer (via the real worker handler and the dispatcher), cardinality cap, read API, MetricsReader, OTLP JSON path and
// tenant isolation, over real HTTP and PostgreSQL. Every test uses its own tenant.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema, withTenant } from '@nexus/database';
import { uuidv7, type StoredOf } from '@nexus/shared';
import { bootApp, dbs, event, inboxRows, pools, post, tenant, type Booted, type SeededTenant, type TestSession } from './helpers.js';
import { actorIn } from './catalog-util.js';
import { METRICS_QUERY_OPTIONS, MetricPointWriter, MetricsReader, SERIES_CAP_PER_PROJECT, type MetricsQueryOptions } from '../src/modules/metrics/index.js';
import { compilePoints } from '../src/modules/metrics/query-compiler.js';
import { attributeHash, boundSeriesAttributes } from '../src/modules/metrics/series-key.js';
import { EventWriterRegistry, TelemetryService, processIngestRequest } from '../src/modules/telemetry/index.js';

let api: Booted;
let telemetry: TelemetryService;
let writer: MetricPointWriter;
let reader: MetricsReader;
beforeAll(async () => {
  api = await bootApp();
  telemetry = api.app.get(TelemetryService);
  writer = api.app.get(MetricPointWriter);
  reader = api.app.get(MetricsReader);
});
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const metricEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({
  schema_version: 1, event_id: uuidv7(), event_type: 'metric', occurred_at: new Date().toISOString(), service: { name: 'checkout-api' },
  payload: { name: 'queue.depth', kind: 'gauge', value: 1, unit: 'items', ...p }, attributes: {}, ...over,
});

async function ingest(t: SeededTenant, evs: unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  const out = await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
  return { res: r, row, out };
}
const ctxOf = (t: SeededTenant) => ({ organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: uuidv7(), receivedAt: new Date() });
const points = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.metricPoints));
const seriesRows = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.metricSeries));
const get = async (path: string, as?: TestSession) => {
  const r = await fetch(`${api.url}/api/v1${path}`, { headers: as ? { cookie: as.cookie } : {} });
  return { status: r.status, json: (await r.json()) as any };
};

/** Stored (post-acceptance) metric events, written through the real writer inside a tenant transaction. */
type SeedPoint = { name?: string; kind?: 'gauge' | 'sum_delta'; value: number; at: Date; service?: string; attrs?: Record<string, string | number | boolean>; unit?: string };
const stored = (p: SeedPoint): StoredOf<'metric'> => ({
  eventType: 'metric', eventId: uuidv7(), occurredAt: p.at.toISOString(), service: p.service ?? 'svc-a', name: p.name ?? 'cpu', kind: p.kind ?? 'gauge', value: p.value,
  ...(p.unit ? { unit: p.unit } : {}), attributes: p.attrs ?? {}, flags: [],
}) as StoredOf<'metric'>;
const seed = (t: SeededTenant, ps: SeedPoint[]) => withTenant(dbs.worker, t.organizationId, (tx) => writer.store(tx, ctxOf(t), ps.map(stored)));

// An hour-aligned base well inside the last day so the daily partitions provisioned by the global setup exist for every point.
const BASE = new Date(Math.floor((Date.now() - 3 * 3_600_000) / 3_600_000) * 3_600_000);
const at = (ms: number) => new Date(BASE.getTime() + ms);
const iso = (d: Date) => encodeURIComponent(d.toISOString());
const qUrl = (t: SeededTenant, p: { name?: string; from?: Date; to?: Date; step?: string; agg?: string; extra?: string } = {}) =>
  `/orgs/${t.organizationId}/metrics/query?project=${t.projectId}&environment=${t.environmentId}&name=${encodeURIComponent(p.name ?? 'cpu')}&from=${iso(p.from ?? BASE)}&to=${iso(p.to ?? at(3 * 60_000))}&step=${p.step ?? '1m'}&agg=${p.agg ?? 'avg'}${p.extra ? `&${p.extra}` : ''}`;
const W24 = { from: at(-21 * 3_600_000), to: at(3 * 3_600_000) }; // 24 h ending no later than now
const sUrl = (t: SeededTenant, extra = '') => `/orgs/${t.organizationId}/metrics/series?project=${t.projectId}&environment=${t.environmentId}${extra ? `&${extra}` : ''}`;

describe('series identity helpers', () => {
  it('bounds attributes (allowlisted key pattern, scalars only, 128 chars, 8 keys, deterministic order) and hashes canonically', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${String(i).padStart(2, '0')}`, `v${i}`]));
    const b = boundSeriesAttributes({ ...many, 'bad key': 'x', '': 'y', nested: { a: 1 }, list: [1], long: 'é'.repeat(500), num: 5, flag: true, nul: 'a\u0000b' });
    expect(Object.keys(b)).toHaveLength(8);
    expect(Object.keys(b)).toEqual([...Object.keys(b)].sort());
    expect(boundSeriesAttributes({ a: 'x'.repeat(500) }).a).toHaveLength(128);
    expect(boundSeriesAttributes({ n: 5, f: false, 'x y': 1, o: {}, nul: 'a\u0000b' })).toEqual({ f: 'false', n: '5', nul: 'ab' });
    expect(Object.keys(boundSeriesAttributes(JSON.parse('{"__proto__":"p","a":"1"}')))).toEqual(['__proto__', 'a']);
    expect(attributeHash('gauge', boundSeriesAttributes({ b: '2', a: '1' }))).toBe(attributeHash('gauge', boundSeriesAttributes({ a: '1', b: '2' })));
    expect(attributeHash('gauge', { a: '1' })).not.toBe(attributeHash('sum_delta', { a: '1' }));
    expect(attributeHash('gauge', { a: '1' })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('writer (real worker handler and dispatcher)', () => {
  it('metric events are enabled at ingestion, stored through the worker, series and services created, tenancy from the inbox row only; sum_delta is stored as deltas', async () => {
    const t = await tenant('mw-basic');
    expect(api.app.get(EventWriterRegistry).has('metric')).toBe(true);
    const a = metricEv({ attributes: { host: 'h1', 'bad key': 'x' } }, { value: 3, name: 'jobs.done', kind: 'sum_delta', unit: '1' });
    const b = metricEv({ attributes: { host: 'h1' } }, { value: 4, name: 'jobs.done', kind: 'sum_delta', unit: '1' });
    const { out } = await ingest(t, [a, b, metricEv({ service: { name: 'other' } }, { value: 9.5 })]);
    expect(out).toMatchObject({ status: 'processed', received: 3, inserted: 3, duplicates: 0 });
    const s = await seriesRows(t.organizationId);
    expect(s).toHaveLength(2); // jobs.done (host h1) and queue.depth (service other)
    const jobs = s.find((x) => x.name === 'jobs.done')!;
    expect(jobs).toMatchObject({ organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, kind: 'sum_delta', unit: '1', attributes: { host: 'h1' } });
    expect(Object.keys(jobs.attributes as object)).toEqual(['host']);
    const p = (await points(t.organizationId)).filter((x) => x.seriesId === jobs.id).map((x) => x.value).sort();
    expect(p).toEqual([3, 4]); // deltas, never cumulated
    const svc = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.services));
    expect(svc.map((x) => x.name).sort()).toEqual(['checkout-api', 'other']);
  });

  it('attribute sets, kinds and services define distinct series; attribute order does not', async () => {
    const t = await tenant('mw-identity');
    await seed(t, [
      { value: 1, at: at(0), attrs: { a: '1', b: '2' } }, { value: 2, at: at(1000), attrs: { b: '2', a: '1' } }, // same series
      { value: 3, at: at(2000), attrs: { a: '1' } }, { value: 4, at: at(3000), kind: 'sum_delta', attrs: { a: '1' } }, { value: 5, at: at(4000), service: 'svc-b', attrs: { a: '1' } },
    ]);
    expect(await seriesRows(t.organizationId)).toHaveLength(4);
    expect(await points(t.organizationId)).toHaveLength(5);
  });

  it('redelivery is a no-op and a forced re-dispatch inserts nothing (primary key dedup)', async () => {
    const t = await tenant('mw-dup');
    const { row, out } = await ingest(t, [metricEv(), metricEv({ attributes: { x: 'y' } })]);
    expect(out).toMatchObject({ inserted: 2 });
    const job = { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() };
    expect(await processIngestRequest(dbs.worker, telemetry, job)).toEqual({ status: 'noop' });
    const events = (row.payload as { events: unknown[] }).events;
    const again = await withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, ctxOf(t), events));
    expect(again).toMatchObject({ received: 2, inserted: 0, duplicates: 2 });
    expect(await points(t.organizationId)).toHaveLength(2);
    expect(await seriesRows(t.organizationId)).toHaveLength(2);
  });

  it('is atomic with the other types: an exception in the same request rolls the points and series back', async () => {
    const t = await tenant('mw-atomic');
    const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event(), metricEv()] } });
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
    const evs = (row.payload as { events: any[] }).events;
    expect(evs.map((e) => e.eventType)).toEqual(['exception', 'metric']);
    await expect(withTenant(dbs.worker, t.organizationId, async (tx) => {
      await telemetry.dispatch(tx, { ...ctxOf(t), requestId: row.id, receivedAt: row.receivedAt }, evs);
      throw new Error('boom after both writers ran');
    })).rejects.toThrow('boom');
    expect(await points(t.organizationId)).toHaveLength(0);
    expect(await seriesRows(t.organizationId)).toHaveLength(0);
    expect(await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.errorEvents))).toHaveLength(0);
  });

  it('a corrupt stored metric event is poison (deterministic), not a retried database error', async () => {
    const t = await tenant('mw-poison');
    for (const bad of [{ eventId: 'nope' }, { name: '' }, { kind: 'histogram' }, { value: Number.NaN }, { value: 'x' }, { occurredAt: 'garbage' }]) {
      await expect(withTenant(dbs.worker, t.organizationId, (tx) => writer.store(tx, ctxOf(t), [{ ...stored({ value: 1, at: new Date() }), ...bad } as never]))).rejects.toThrow(/corrupt/);
    }
  });

  it('cap: the 501st series of a project is dropped and counted, existing series keep writing, a warning is logged once, and another project is unaffected', async () => {
    const a = await tenant('mw-cap-a');
    const b = await tenant('mw-cap-b');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const out = await seed(a, Array.from({ length: SERIES_CAP_PER_PROJECT + 3 }, (_, i) => ({ name: `m${i}`, value: i, at: at(i * 1000) })));
      expect(out).toMatchObject({ received: 503, inserted: 500, duplicates: 0, droppedSeriesCap: 3 });
      expect(await seriesRows(a.organizationId)).toHaveLength(500);
      expect(await points(a.organizationId)).toHaveLength(500);
      // an existing series still writes; a new one is dropped; both counted separately
      const again = await seed(a, [{ name: 'm0', value: 99, at: at(600_000) }, { name: 'brand-new', value: 1, at: at(600_000) }]);
      expect(again).toMatchObject({ received: 2, inserted: 1, droppedSeriesCap: 1 });
      expect((await seriesRows(a.organizationId)).some((s) => s.name === 'brand-new')).toBe(false);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('series_cardinality_exceeded'))).toHaveLength(1); // rate limited per project
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/m0|brand-new/); // no event content in the log
      // tenant B is unaffected by A's cap
      expect(await seed(b, [{ name: 'fresh', value: 1, at: at(0) }])).toMatchObject({ inserted: 1, droppedSeriesCap: 0 });
    } finally { warn.mockRestore(); }
  }, 60_000);

  it('cap is race-free: two workers racing for the last slot of one project create exactly one series and drop the other (the trigger never fires)', async () => {
    const t = await tenant('mw-race');
    const serviceId = uuidv7();
    await withTenant(dbs.worker, t.organizationId, (tx) => tx.insert(schema.services).values({ id: serviceId, organizationId: t.organizationId, projectId: t.projectId, name: 'prefill', technology: 'nodejs' }));
    await withTenant(dbs.worker, t.organizationId, (tx) => tx.insert(schema.metricSeries).values(Array.from({ length: 499 }, (_, i) => ({
      id: uuidv7(), organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, serviceId, name: `s${i}`, kind: 'gauge', attributeHash: attributeHash('gauge', { i: String(i) }), attributes: { i: String(i) },
    }))));
    const [x, y] = await Promise.all([seed(t, [{ name: 'racer-1', value: 1, at: at(0) }]), seed(t, [{ name: 'racer-2', value: 1, at: at(0) }])]);
    expect(x.inserted + y.inserted).toBe(1);
    expect(x.droppedSeriesCap + y.droppedSeriesCap).toBe(1);
    expect(await seriesRows(t.organizationId)).toHaveLength(500);
  }, 60_000);

  it('adversarial attribute sets and unicode names are bounded: at most 64 accepted keys become at most 8 series dimensions', async () => {
    const t = await tenant('mw-adv');
    const attrs = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, 'v'.repeat(400)]));
    const { out } = await ingest(t, [metricEv({ attributes: attrs }, { name: '遅延.レイテンシ'.repeat(10) }), metricEv({}, { name: 'n'.repeat(200) })]);
    expect(out).toMatchObject({ inserted: 2 });
    const s = await seriesRows(t.organizationId);
    for (const row of s) {
      expect(Object.keys(row.attributes as object).length).toBeLessThanOrEqual(8);
      for (const v of Object.values(row.attributes as Record<string, string>)) expect(v.length).toBeLessThanOrEqual(128);
    }
  });
});

describe('query API: aggregations against hand-computed values', () => {
  // gauge "cpu": minute buckets from BASE; half-open window [BASE, BASE+3m)
  const gauge: SeedPoint[] = [
    { value: 10, at: at(0) }, { value: 20, at: at(20_000) }, { value: 30, at: at(59_000) },
    { value: 5, at: at(60_000) }, { value: 7, at: at(119_999) },
    { value: 100, at: at(120_000) },
    { value: 1000, at: at(180_000) }, // == to: excluded
    { value: 555, at: at(-1) },      // before from: excluded
  ];

  it('avg, min, max, sum per bucket; boundaries are epoch-aligned and the window is half-open', async () => {
    const t = await tenant('mq-agg');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, gauge);
    const expectPts = async (agg: string, want: number[]) => {
      const r = await get(qUrl(t, { agg }), session);
      expect(r.status, agg).toBe(200);
      expect(r.json.series).toHaveLength(1);
      expect(r.json.series[0].points.map((p: any) => p.t)).toEqual([at(0).toISOString(), at(60_000).toISOString(), at(120_000).toISOString()]);
      expect(r.json.series[0].points.map((p: any) => p.v)).toEqual(want);
      expect(r.json).toMatchObject({ step_seconds: 60, agg, from: BASE.toISOString() });
    };
    await expectPts('avg', [20, 6, 100]);
    await expectPts('min', [10, 5, 100]);
    await expectPts('max', [30, 7, 100]);
    await expectPts('sum', [60, 12, 100]);
  });

  it('rate (per second) is available for sum_delta only: sum of deltas / step; a gauge gets 400 agg_invalid', async () => {
    const t = await tenant('mq-rate');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, [
      { name: 'reqs', kind: 'sum_delta', value: 30, at: at(0) }, { name: 'reqs', kind: 'sum_delta', value: 30, at: at(59_999) }, { name: 'reqs', kind: 'sum_delta', value: 12, at: at(60_000) }, { name: 'reqs', kind: 'sum_delta', value: 100, at: at(120_000) },
      { name: 'cpu', value: 5, at: at(0) },
    ]);
    const r = await get(qUrl(t, { name: 'reqs', agg: 'rate' }), session);
    expect(r.status).toBe(200);
    expect(r.json.series[0].points.map((p: any) => p.v)).toEqual([1, 0.2, 100 / 60]);
    expect((await get(qUrl(t, { name: 'reqs', agg: 'sum' }), session)).json.series[0].points.map((p: any) => p.v)).toEqual([60, 12, 100]);
    const g = await get(qUrl(t, { name: 'cpu', agg: 'rate' }), session);
    expect(g.status).toBe(400);
    expect(g.json.code).toBe('agg_invalid');
    // rate at a 5 minute step: (30 + 30 + 12 + 100) / 300
    const r5 = await get(qUrl(t, { name: 'reqs', agg: 'rate', step: '5m', from: BASE, to: at(5 * 60_000) }), session);
    expect(r5.json.series[0].points).toHaveLength(1);
    expect(r5.json.series[0].points[0].v).toBeCloseTo(172 / 300, 12);
  });

  it('steps 10s and 1h bucket correctly; series with attributes are separate lines and attribute filters pick one; a service filter picks by service', async () => {
    const t = await tenant('mq-steps');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, [
      { value: 1, at: at(1_000), attrs: { region: 'eu' } }, { value: 3, at: at(9_999), attrs: { region: 'eu' } }, { value: 10, at: at(10_000), attrs: { region: 'eu' } },
      { value: 50, at: at(2_000), attrs: { region: 'us' } }, { value: 70, at: at(30 * 60_000), service: 'svc-b', attrs: { region: 'eu' } },
    ]);
    const s10 = await get(qUrl(t, { step: '10s', from: BASE, to: at(60_000), extra: 'attr.region=eu&service=svc-a' }), session);
    expect(s10.json.series).toHaveLength(1);
    expect(s10.json.series[0]).toMatchObject({ service: 'svc-a', attributes: { region: 'eu' }, kind: 'gauge' });
    expect(s10.json.series[0].points).toEqual([{ t: at(0).toISOString(), v: 2 }, { t: at(10_000).toISOString(), v: 10 }]);
    const all = await get(qUrl(t, { step: '1h', from: BASE, to: at(3_600_000), agg: 'max' }), session);
    expect(all.json.series.map((s: any) => [s.service, s.attributes.region, s.points.map((p: any) => p.v)]).sort()).toEqual([['svc-a', 'eu', [10]], ['svc-a', 'us', [50]], ['svc-b', 'eu', [70]]]);
    expect((await get(qUrl(t, { step: '1h', from: BASE, to: at(3_600_000), extra: 'attr.region=us' }), session)).json.series).toHaveLength(1);
    expect((await get(qUrl(t, { step: '1h', from: BASE, to: at(3_600_000), extra: 'service=svc-b' }), session)).json.series).toHaveLength(1);
  });
});

describe('query API: validation, limits, bound parameters, no oracle', () => {
  it('rejects bad requests with stable codes', async () => {
    const t = await tenant('mv-codes');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const code = async (path: string) => { const r = await get(path, session); return [r.status, r.json.code]; };
    const base = `/orgs/${t.organizationId}/metrics/query?project=${t.projectId}&environment=${t.environmentId}&name=cpu&from=${iso(BASE)}&to=${iso(at(60_000))}&step=1m&agg=avg`;
    expect(await code(base)).toEqual([200, undefined]);
    expect(await code(base.replace(`&from=${iso(BASE)}`, ''))).toEqual([400, 'time_range_required']);
    expect(await code(base.replace(`from=${iso(BASE)}`, `from=${iso(at(-26 * 3_600_000))}`).replace(`&to=${iso(at(60_000))}`, `&to=${iso(BASE)}`))).toEqual([400, 'range_too_large']);
    expect(await code(base.replace(`&to=${iso(at(60_000))}`, `&to=${iso(new Date(Date.now() + 3_600_000))}`))).toEqual([400, 'invalid_window']);
    expect(await code(base.replace(`&to=${iso(at(60_000))}`, `&to=${iso(new Date(BASE.getTime() - 1000))}`))).toEqual([400, 'invalid_window']);
    expect(await code(base.replace('from=', 'from=yesterday&x='))).toEqual([400, 'invalid_time']);
    expect(await code(base.replace('step=1m', 'step=7s'))).toEqual([400, 'step_invalid']);
    expect(await code(base.replace('step=1m', 'step=constructor'))).toEqual([400, 'step_invalid']);
    expect(await code(base.replace('agg=avg', 'agg=p99'))).toEqual([400, 'agg_invalid']);
    expect(await code(base.replace('&agg=avg', ''))).toEqual([400, 'agg_invalid']);
    expect(await code(base.replace('&name=cpu', ''))).toEqual([400, 'name_required']);
    expect(await code(`${base}&attr.a=1&attr.b=2&attr.c=3&attr.d=4`)).toEqual([400, 'too_many_filters']);
    expect(await code(`${base}&attr.${encodeURIComponent('a b')}=1`)).toEqual([400, 'invalid_attribute_filter']);
    expect(await code(`${base}&attr.a=1&attr.a=2`)).toEqual([400, 'invalid_attribute_filter']);
    expect(await code(`${base}&attr.a=${'x'.repeat(129)}`)).toEqual([400, 'invalid_attribute_filter']);
    expect(await code(base.replace('&name=cpu', `&name=${'n'.repeat(201)}`))).toEqual([400, 'invalid_name']);
    expect(await code(`${base}&name=again`)).toEqual([400, 'name_required']); // repeated parameter
    // 24 h at a 1 minute step needs 1440 points per series: over the 1000 point response limit
    const day = (u: string) => u.replace(`from=${iso(BASE)}`, `from=${iso(W24.from)}`).replace(`&to=${iso(at(60_000))}`, `&to=${iso(W24.to)}`);
    expect(await code(day(base))).toEqual([400, 'step_too_small']);
    expect(await code(day(base).replace('step=1m', 'step=5m'))).toEqual([200, undefined]);
    // project/environment: 404 when foreign or not uuid
    expect((await get(base.replace(t.projectId, uuidv7()), session)).status).toBe(404);
    expect((await get(base.replace(t.environmentId, 'not-a-uuid'), session)).status).toBe(404);
    expect((await get(base.replace(`project=${t.projectId}&`, ''), session)).json.code).toBe('project_required');
  });

  it('series and point limits: more than 20 matching series needs a narrower selector; series x buckets is bounded by 1000', async () => {
    const t = await tenant('mv-limits');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, Array.from({ length: 21 }, (_, i) => ({ name: 'wide', value: i, at: at(i * 1000), attrs: { n: String(i) } })));
    const wide = await get(qUrl(t, { name: 'wide', step: '1h', from: BASE, to: at(3_600_000) }), session);
    expect([wide.status, wide.json.code]).toEqual([400, 'too_many_series']);
    expect((await get(qUrl(t, { name: 'wide', step: '1h', from: BASE, to: at(3_600_000), extra: 'attr.n=3' }), session)).json.series).toHaveLength(1);
    // 4 series x 288 buckets (24 h at 5 m) = 1152 > 1000
    await seed(t, Array.from({ length: 4 }, (_, i) => ({ name: 'four', value: i, at: at(i * 1000), attrs: { n: String(i) } })));
    const four = await get(qUrl(t, { name: 'four', step: '5m', ...W24 }), session);
    expect([four.status, four.json.code]).toEqual([400, 'too_many_points']);
    expect((await get(qUrl(t, { name: 'four', step: '15m', ...W24 }), session)).status).toBe(200);
  });

  it('unknown series, unknown service and a foreign tenant name are indistinguishable empty 200s (no existence oracle)', async () => {
    const a = await tenant('mv-oracle-a');
    const b = await tenant('mv-oracle-b');
    const { session } = await actorIn(a.organizationId, 'viewer');
    await seed(a, [{ name: 'real', value: 1, at: at(0) }]);
    await seed(b, [{ name: 'only-in-b', value: 1, at: at(0) }]);
    const strip = (j: any) => ({ ...j, series: j.series });
    const unknown = await get(qUrl(a, { name: 'does-not-exist' }), session);
    const unknownSvc = await get(qUrl(a, { name: 'real', extra: 'service=ghost' }), session);
    const foreign = await get(qUrl(a, { name: 'only-in-b' }), session);
    const unknownAttr = await get(qUrl(a, { name: 'real', extra: 'attr.zzz=1' }), session);
    for (const r of [unknown, unknownSvc, foreign, unknownAttr]) { expect(r.status).toBe(200); expect(strip(r.json).series).toEqual([]); }
    expect(unknown.json).toEqual({ ...foreign.json });
    expect((await get(qUrl(a, { name: 'real' }), session)).json.series).toHaveLength(1);
  });

  it('all values are bind parameters: SQL snapshot, and injection strings in name, service and attributes are inert', async () => {
    const t = await tenant('mv-sql');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const evil = `x'; DROP TABLE metric_points; --`;
    const ids = [uuidv7(), uuidv7()];
    const q = compilePoints({ organizationId: t.organizationId, seriesIds: ids, from: BASE, to: at(60_000), stepSeconds: 60, agg: 'rate' });
    const d = new PgDialect().sqlToQuery(q);
    const norm = d.sql.replace(/\$\d+/g, '$n').replace(/\s+/g, ' ').trim();
    expect(norm).toBe('select series_id, (floor(extract(epoch from occurred_at))::bigint / $n::bigint) * $n::bigint as bucket, sum(value) / $n::double precision as v from metric_points where organization_id = $n::uuid and series_id in ($n::uuid, $n::uuid) and occurred_at >= $n::timestamptz and occurred_at < $n::timestamptz group by 1, 2 order by 1, 2');
    expect(d.params).toEqual([60, 60, 60, t.organizationId, ...ids, BASE.toISOString(), at(60_000).toISOString()]);
    expect(d.params).toContain(t.organizationId);
    expect(d.sql).not.toContain(t.organizationId);
    await seed(t, [{ name: evil, value: 1, at: at(0), attrs: { k: evil }, service: evil }]);
    const r = await get(qUrl(t, { name: evil, extra: `attr.k=${encodeURIComponent(evil)}&service=${encodeURIComponent(evil)}` }), session);
    expect(r.status).toBe(200);
    expect(r.json.series).toHaveLength(1);
    expect(r.json.series[0]).toMatchObject({ name: evil, service: evil, attributes: { k: evil } });
    // the same strings as prefix filters of the series list match literally (LIKE wildcards are not interpreted)
    await seed(t, [{ name: '100%_done', value: 1, at: at(0) }, { name: '100abc', value: 1, at: at(0) }]);
    const pct = await get(sUrl(t, `name=${encodeURIComponent('100%')}`), session);
    expect(pct.json.items.map((i: any) => i.name)).toEqual(['100%_done']);
    expect((await get(sUrl(t, `name=${encodeURIComponent("'; DROP TABLE metric_series; --")}`), session)).json.items).toEqual([]);
    expect(await points(t.organizationId)).toHaveLength(3);
  });

  it('statement timeout is 422 query_too_expensive with a hint, nothing internal leaks, and the pool stays usable', async () => {
    const t = await tenant('mv-slow');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, [{ value: 1, at: at(0) }]);
    const opts = api.app.get<MetricsQueryOptions>(METRICS_QUERY_OPTIONS, { strict: false });
    const saved = { ...opts };
    Object.assign(opts, { statementTimeoutMs: 100, testSlowdownMs: 1500 });
    let r;
    try { r = await get(qUrl(t), session); } finally { Object.assign(opts, saved); }
    expect(r.status).toBe(422);
    expect(r.json.code).toBe('query_too_expensive');
    expect(r.json.detail).toMatch(/shorter time range/);
    expect(JSON.stringify(r.json)).not.toContain('metric_points');
    for (let i = 0; i < 25; i++) expect((await get(qUrl(t), session)).status).toBe(200);
  });

  it('adversarial inputs are always 4xx or 200, never 5xx', async () => {
    const t = await tenant('mv-adv');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const extras = ['name=' + '日本語'.repeat(200), 'service=a%00b', 'attr.k=%00', `attr.${'a'.repeat(200)}=1`, 'attr[k]=1', 'attr.=1', 'step=%00', 'agg=%27', 'from=&to=', 'name=&name=x', 'limit=-1'];
    for (const e of extras) {
      const r = await get(qUrl(t, { extra: e }), session);
      expect(r.status, e.slice(0, 40)).toBeLessThan(500);
      const s = await get(sUrl(t, e), session);
      expect(s.status, e.slice(0, 40)).toBeLessThan(500);
    }
    for (const bad of ['cursor=zzz', 'cursor=' + 'a'.repeat(5000), 'limit=abc', 'limit=0', 'limit=9999999', 'name=a&name=b']) expect((await get(sUrl(t, bad), session)).status, bad).toBeLessThan(500);
  });
});

describe('series list API', () => {
  it('lists with service and name-prefix filters, keyset pagination (no gaps, no duplicates) and a tamper-proof cursor', async () => {
    const t = await tenant('ms-list');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seed(t, [
      ...Array.from({ length: 5 }, (_, i) => ({ name: `http.latency`, value: i, at: at(i * 1000), attrs: { route: `/r${i}` } })),
      { name: 'http.errors', value: 1, at: at(0) }, { name: 'queue.depth', value: 1, at: at(0), service: 'worker' },
    ]);
    const all = await get(sUrl(t), session);
    expect(all.status).toBe(200);
    expect(all.json.items).toHaveLength(7);
    expect(all.json.items[0]).toMatchObject({ name: 'http.errors', kind: 'gauge', service: 'svc-a', attributes: {} });
    expect(all.json.items.every((i: any) => typeof i.first_seen_at === 'string' && typeof i.last_seen_at === 'string')).toBe(true);
    expect((await get(sUrl(t, 'service=worker'), session)).json.items.map((i: any) => i.name)).toEqual(['queue.depth']);
    expect((await get(sUrl(t, 'name=http.'), session)).json.items).toHaveLength(6);
    expect((await get(sUrl(t, 'service=ghost'), session)).json).toEqual({ items: [], next_cursor: null });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p: any = await get(sUrl(t, `limit=3${cursor ? `&cursor=${cursor}` : ''}`), session);
      expect(p.status).toBe(200);
      seen.push(...p.json.items.map((x: any) => x.id));
      cursor = p.json.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(seen).toEqual(all.json.items.map((x: any) => x.id));
    const first = (await get(sUrl(t, 'limit=3'), session)).json.next_cursor as string;
    expect((await get(sUrl(t, `limit=3&name=http&cursor=${first}`), session)).json.code).toBe('invalid_cursor'); // replay with other filters
    const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(first, 'base64url').toString()), n: '' })).toString('base64url');
    expect((await get(sUrl(t, `limit=3&cursor=${tampered}`), session)).json.code).toBe('invalid_cursor');
  });
});

describe('end to end', () => {
  it('SDK events over HTTP, processed by the real worker handler, read back by a viewer; planted secrets in attributes are never returned', async () => {
    const t = await tenant('me-sdk');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const secret = 'sk_live_' + 'SUPERSECRETVALUE1234567890';
    const when = (ms: number) => at(ms).toISOString();
    const { out } = await ingest(t, [
      metricEv({ occurred_at: when(5_000), attributes: { region: 'eu', password: 'hunter2', note: `Authorization: Bearer ${secret}` } }, { name: 'pool.utilization', value: 0.5, unit: 'ratio' }),
      metricEv({ occurred_at: when(10_000), attributes: { region: 'eu', password: 'hunter2', note: `Authorization: Bearer ${secret}` } }, { name: 'pool.utilization', value: 0.9, unit: 'ratio' }),
      metricEv({ occurred_at: when(70_000) }, { name: 'pool.utilization', value: 0.1 }),
    ]);
    expect(out).toMatchObject({ received: 3 });
    // the first two events differ only by occurred_at; password/note are scrubbed before storage so both land on one series
    const list = await get(sUrl(t, 'name=pool'), session);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain(secret);
    expect(JSON.stringify(list.json)).not.toContain('hunter2');
    const q = await get(qUrl(t, { name: 'pool.utilization', agg: 'max', extra: 'attr.region=eu' }), session);
    expect(q.status).toBe(200);
    expect(JSON.stringify(q.json)).not.toContain(secret);
    expect(q.json.series).toHaveLength(1);
    expect(q.json.series[0]).toMatchObject({ unit: 'ratio', service: 'checkout-api' });
    expect(q.json.series[0].points).toEqual([{ t: when(0), v: 0.9 }]);
    // the planted values are redacted in the series attributes as well
    expect(JSON.stringify(q.json.series[0].attributes)).toContain('[REDACTED]');
  });

  it('OTLP JSON: gauge and delta sum are stored and queryable; cumulative sum and histogram are rejected in the same request (partialSuccess)', async () => {
    const t = await tenant('me-otlp');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const ns = (d: Date) => String(BigInt(d.getTime()) * 1_000_000n);
    const attrs = (o: Record<string, string>) => Object.entries(o).map(([key, v]) => ({ key, value: { stringValue: v } }));
    const doc = { resourceMetrics: [{
      resource: { attributes: attrs({ 'service.name': 'otlp-svc', 'host.name': 'h1' }) },
      scopeMetrics: [{ metrics: [
        { name: 'queue.age', unit: 's', gauge: { dataPoints: [{ asDouble: 12.5, timeUnixNano: ns(at(5_000)), attributes: attrs({ queue: 'emails' }) }, { asDouble: 30, timeUnixNano: ns(at(65_000)), attributes: attrs({ queue: 'emails' }) }] } },
        { name: 'jobs.done', unit: '1', sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ asInt: '8', timeUnixNano: ns(at(5_000)) }, { asInt: '4', timeUnixNano: ns(at(10_000)) }] } },
        { name: 'cum', sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asInt: '8', timeUnixNano: ns(at(5_000)) }] } },
        { name: 'lat', histogram: { aggregationTemporality: 1, dataPoints: [{ count: '1', sum: 1, timeUnixNano: ns(at(5_000)) }] } },
      ] }],
    }] };
    const res = await fetch(`${api.url}/api/v1/otlp/v1/metrics`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.apiKey}` }, body: JSON.stringify(doc) });
    expect(res.status).toBe(200);
    const body = await res.json() as { partialSuccess?: { rejectedDataPoints?: number | string; errorMessage?: string } };
    expect(Number(body.partialSuccess?.rejectedDataPoints)).toBe(2);
    expect(body.partialSuccess?.errorMessage ?? '').not.toContain('not enabled');
    for (const row of await inboxRows(t.organizationId)) {
      await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
    }
    const gaugeQ = await get(qUrl(t, { name: 'queue.age', agg: 'avg', extra: 'attr.queue=emails' }), session);
    expect(gaugeQ.json.series).toHaveLength(1);
    expect(gaugeQ.json.series[0]).toMatchObject({ service: 'otlp-svc', unit: 's', kind: 'gauge' });
    expect(gaugeQ.json.series[0].points.map((p: any) => p.v)).toEqual([12.5, 30]);
    const sumQ = await get(qUrl(t, { name: 'jobs.done', agg: 'sum' }), session);
    expect(sumQ.json.series[0].kind).toBe('sum_delta');
    expect(sumQ.json.series[0].points.map((p: any) => p.v)).toEqual([12]);
    expect((await get(qUrl(t, { name: 'cum' }), session)).json.series).toEqual([]);
    expect((await get(qUrl(t, { name: 'lat' }), session)).json.series).toEqual([]);
  });
});

describe('tenant isolation and authorization', () => {
  it('A never sees B data; B ids under A path are 404; foreign org is 404; anonymous is 401; roles with event.read can read', async () => {
    const a = await tenant('mi-a');
    const b = await tenant('mi-b');
    const ua = await actorIn(a.organizationId, 'viewer');
    const ub = await actorIn(b.organizationId, 'admin');
    await seed(a, [{ name: 'same', value: 1, at: at(0) }]);
    await seed(b, [{ name: 'same', value: 99, at: at(0) }]);
    expect((await get(qUrl(a, { name: 'same' }), ua.session)).json.series[0].points[0].v).toBe(1);
    expect((await get(qUrl(b, { name: 'same' }), ub.session)).json.series[0].points[0].v).toBe(99);
    expect((await get(sUrl(a), ua.session)).json.items).toHaveLength(1);
    expect((await get(sUrl(a), ub.session)).status).toBe(404);
    expect((await get(`/orgs/${a.organizationId}/metrics/series?project=${b.projectId}&environment=${b.environmentId}`, ua.session)).status).toBe(404);
    expect((await get(`/orgs/${a.organizationId}/metrics/query?project=${b.projectId}&environment=${b.environmentId}&name=same&from=${iso(BASE)}&to=${iso(at(60_000))}&step=1m&agg=avg`, ua.session)).status).toBe(404);
    expect((await get(sUrl(a))).status).toBe(401);
    expect((await get(qUrl(a))).status).toBe(401);
  });

  it('series and points rows carry the inbox tenant (never a payload value): a payload claiming another project fails the whole request (403) before storage', async () => {
    const a = await tenant('mi-claim-a');
    const b = await tenant('mi-claim-b');
    const r = await post(api.url, { key: a.apiKey, body: { schema_version: 1, events: [metricEv({ project_id: b.projectId, organization_id: b.organizationId })] } });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('credential_scope_mismatch');
    expect(await seriesRows(b.organizationId)).toHaveLength(0);
    expect(await seriesRows(a.organizationId)).toHaveLength(0);
  });
});

describe('MetricsReader (public reader for rules)', () => {
  const agg = (t: SeededTenant, o: Partial<Parameters<MetricsReader['aggregate']>[1]> = {}) =>
    withTenant(dbs.worker, t.organizationId, (tx) => reader.aggregate(tx, { projectId: t.projectId, environmentId: t.environmentId, seriesName: 'cpu', aggregation: 'avg', window: { from: BASE, to: at(3 * 60_000) }, ...o }));

  it('avg, min, max, sum over the raw points of a half-open window; no data is null, never 0', async () => {
    const t = await tenant('mr-basic');
    await seed(t, [{ value: 10, at: at(0) }, { value: 20, at: at(30_000) }, { value: 60, at: at(179_999) }, { value: 1000, at: at(180_000) }, { value: -5, at: at(-1) }]);
    expect(await agg(t)).toEqual({ value: 30, points: 3 });
    expect(await agg(t, { aggregation: 'min' })).toEqual({ value: 10, points: 3 });
    expect(await agg(t, { aggregation: 'max' })).toEqual({ value: 60, points: 3 });
    expect(await agg(t, { aggregation: 'sum' })).toEqual({ value: 90, points: 3 });
    expect(await agg(t, { seriesName: 'nope' })).toBeNull();
    expect(await agg(t, { window: { from: at(10 * 60_000), to: at(11 * 60_000) } })).toBeNull();
    expect(await agg(t, { window: { from: at(179_999), to: at(180_000) } })).toEqual({ value: 60, points: 1 });
  });

  it('combines all attribute variants of a name; serviceId and attribute filters narrow; other tenants and environments never leak in', async () => {
    const t = await tenant('mr-scope');
    const other = await tenant('mr-scope-other');
    await seed(t, [{ value: 10, at: at(0), attrs: { r: 'eu' } }, { value: 30, at: at(1000), attrs: { r: 'us' } }, { value: 100, at: at(2000), service: 'svc-b' }]);
    await seed(other, [{ value: 1_000_000, at: at(0) }]);
    expect(await agg(t, { aggregation: 'sum' })).toEqual({ value: 140, points: 3 });
    expect(await agg(t, { aggregation: 'sum', attributes: { r: 'us' } })).toEqual({ value: 30, points: 1 });
    const svcB = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select({ id: schema.services.id }).from(schema.services).where(and(eq(schema.services.projectId, t.projectId), eq(schema.services.name, 'svc-b'))));
    expect(await agg(t, { aggregation: 'sum', serviceId: svcB[0]!.id })).toEqual({ value: 100, points: 1 });
    // another environment of the same tenant has nothing; a foreign project id yields null (RLS)
    expect(await agg(t, { environmentId: uuidv7() })).toBeNull();
    expect(await withTenant(dbs.worker, t.organizationId, (tx) => reader.aggregate(tx, { projectId: other.projectId, environmentId: other.environmentId, seriesName: 'cpu', aggregation: 'max', window: { from: BASE, to: at(60_000) } }))).toBeNull();
    // injection strings are bind parameters
    expect(await agg(t, { seriesName: `x' OR '1'='1`, attributes: { r: `' OR 1=1 --` } })).toBeNull();
  });

  it('is bounded: windows over 24 h, empty windows, unknown aggregations and more than 3 or invalid attribute filters are refused', async () => {
    const t = await tenant('mr-bounds');
    await expect(agg(t, { window: { from: BASE, to: new Date(BASE.getTime() + 24 * 3_600_000 + 1) } })).rejects.toThrow(RangeError);
    await expect(agg(t, { window: { from: BASE, to: BASE } })).rejects.toThrow(RangeError);
    await expect(agg(t, { aggregation: 'p99' as never })).rejects.toThrow(RangeError);
    await expect(agg(t, { attributes: { a: '1', b: '2', c: '3', d: '4' } })).rejects.toThrow(RangeError);
    await expect(agg(t, { attributes: { 'bad key': '1' } })).rejects.toThrow(RangeError);
    expect(await agg(t, { window: { from: BASE, to: new Date(BASE.getTime() + 24 * 3_600_000) } })).toBeNull();
  });

  it('without a tenant context the reader sees nothing (fail closed)', async () => {
    const t = await tenant('mr-noctx');
    await seed(t, [{ value: 1, at: at(0) }]);
    const res = await pools.worker.query('SELECT count(*)::int AS n FROM metric_points');
    expect(res.rows[0].n).toBe(0);
  });
});
