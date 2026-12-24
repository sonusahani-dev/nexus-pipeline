// Task 3.14: log writer (via the real worker handler) and the read API, over real HTTP and PostgreSQL. Every test uses its own tenant.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, dbs, event, inboxRows, pools, post, tenant, type Booted, type SeededTenant, type TestSession } from './helpers.js';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { LOGS_QUERY_OPTIONS, type LogsQueryOptions } from '../src/modules/logs/index.js';
import { TelemetryService, processIngestRequest, EventWriterRegistry } from '../src/modules/telemetry/index.js';
import { actorIn } from './catalog-util.js';

let api: Booted;
let telemetry: TelemetryService;
beforeAll(async () => {
  api = await bootApp();
  telemetry = api.app.get(TelemetryService);
});
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const logEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({
  schema_version: 1, event_id: uuidv7(), event_type: 'log', occurred_at: new Date().toISOString(), service: { name: 'checkout-api' }, release: 'v1',
  severity: 'info', payload: { message: 'hello', logger: 'app', ...p }, attributes: {}, ...over,
});

async function ingest(t: SeededTenant, evs: unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  const out = await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
  return { res: r, row, out };
}
const rows = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.logRecords));
const get = async (base: string, path: string, as?: TestSession) => {
  const r = await fetch(`${base}/api/v1${path}`, { headers: as ? { cookie: as.cookie } : {} });
  return { status: r.status, json: (await r.json()) as any };
};
const win = (hoursBack = 1) => `from=${encodeURIComponent(new Date(Date.now() - hoursBack * 3_600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`;
const url = (t: SeededTenant, extra = '', w = win()) => `/orgs/${t.organizationId}/logs?project=${t.projectId}&environment=${t.environmentId}&${w}${extra ? `&${extra}` : ''}`;

/** Bulk-inserts rows directly as the worker role (pagination volume tests). */
async function seedRows(t: SeededTenant, n: number, at: (i: number) => Date, over: (i: number) => Record<string, unknown> = () => ({})) {
  await withTenant(dbs.worker, t.organizationId, async (tx) => {
    await tx.insert(schema.services).values({ id: uuidv7(), organizationId: t.organizationId, projectId: t.projectId, name: 'bulk', technology: 'nodejs' }).onConflictDoNothing();
    const [svc] = await tx.select({ id: schema.services.id }).from(schema.services).where(sql`${schema.services.name} = 'bulk' and ${schema.services.projectId} = ${t.projectId}`);
    const serviceId = svc!.id;
    for (let i = 0; i < n; i += 500) {
      await tx.insert(schema.logRecords).values(Array.from({ length: Math.min(500, n - i) }, (_, k) => ({
        id: uuidv7(), organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, serviceId, ingestRequestId: uuidv7(), eventId: uuidv7(),
        occurredAt: at(i + k), receivedAt: new Date(), severity: 'info', message: `row ${i + k}`, ...over(i + k),
      })));
    }
  });
}

describe('writer (real worker handler)', () => {
  it('log events are enabled at ingestion and stored with service upsert, tenancy from the inbox row only', async () => {
    const t = await tenant('logw');
    expect(api.app.get(EventWriterRegistry).has('log')).toBe(true);
    const e = logEv({ attributes: { k: 'v' }, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) }, { body: { a: 1 } });
    const { out } = await ingest(t, [e, logEv({ service: { name: 'other-svc' } })]);
    expect(out).toMatchObject({ status: 'processed', received: 2, inserted: 2, duplicates: 0 });
    const r = await rows(t.organizationId);
    expect(r).toHaveLength(2);
    const first = r.find((x) => x.eventId === (e as any).event_id)!;
    expect(first).toMatchObject({ organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, severity: 'info', message: 'hello', logger: 'app', release: 'v1', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), attributes: { k: 'v' }, body: { a: 1 } });
    const svc = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.services));
    expect(svc.map((s) => s.name).sort()).toEqual(['checkout-api', 'other-svc']);
  });

  it('redelivery is a no-op and a replay of the writer inserts nothing (ON CONFLICT DO NOTHING)', async () => {
    const t = await tenant('logdup');
    const { row, out } = await ingest(t, [logEv(), logEv()]);
    expect(out).toMatchObject({ inserted: 2 });
    const job = { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() };
    expect(await processIngestRequest(dbs.worker, telemetry, job)).toEqual({ status: 'noop' });
    // force a re-run past the processed_at guard: the unique index still dedups
    const events = (row.payload as { events: unknown[] }).events;
    const again = await withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, events));
    expect(again).toMatchObject({ received: 2, inserted: 0, duplicates: 2 });
    expect(await rows(t.organizationId)).toHaveLength(2);
  });

  it('is atomic with the other types: an exception in the same request rolls the logs back', async () => {
    const t = await tenant('logatomic');
    const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event(), logEv()] } });
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
    const stored = (row.payload as { events: any[] }).events;
    expect(stored.map((e) => e.eventType)).toEqual(['exception', 'log']);
    await expect(withTenant(dbs.worker, t.organizationId, async (tx) => {
      await telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, stored);
      throw new Error('boom after both writers ran');
    })).rejects.toThrow('boom');
    expect(await rows(t.organizationId)).toHaveLength(0);
    expect(await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.errorEvents))).toHaveLength(0);
  });

  it('a corrupt stored log event is poison (deterministic), not a retried database error', async () => {
    const t = await tenant('logpoison');
    await expect(withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: uuidv7(), receivedAt: new Date() }, [{ eventType: 'log', eventId: 'nope', service: 's', severity: 'info', message: 'm', occurredAt: new Date().toISOString() }]))).rejects.toThrow(/corrupt/);
  });
});

describe('read API', () => {
  it('end to end: ingest over HTTP, process, query; filters, detail, scrubbing visible, viewer can read', async () => {
    const t = await tenant('loge2e');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const secret = 'sk_live_' + 'SUPERSECRETVALUE1234567890';
    await ingest(t, [
      logEv({ severity: 'info', service: { name: 'checkout-api' }, release: 'v1', attributes: { user_id: '42', password: 'hunter2' } }, { message: 'user logged in', logger: 'auth' }),
      logEv({ severity: 'error', service: { name: 'checkout-api' }, release: 'v2', trace_id: 'c'.repeat(32), attributes: { user_id: '43' } }, { message: `payment failed Authorization: Bearer ${secret}`, body: { token: secret, note: 'x' } }),
      logEv({ severity: 'warn', service: { name: 'billing' } }, { message: 'slow' }),
    ]);
    const all = await get(api.url, url(t), session);
    expect(all.status).toBe(200);
    expect(all.json.items).toHaveLength(3);
    expect(all.json).toMatchObject({ next_cursor: null, truncated: false });
    expect(all.json.effective_window.from).toBeTruthy();
    expect(JSON.stringify(all.json)).not.toContain(secret);
    expect(JSON.stringify(all.json)).not.toContain('hunter2');
    const q = async (expr: string) => (await get(api.url, url(t, `q=${encodeURIComponent(expr)}`), session)).json.items.map((i: any) => i.message.slice(0, 6));
    expect((await q('service:billing')).length).toBe(1);
    expect((await q('level:>=warn')).length).toBe(2);
    expect((await q('level:error release:v2')).length).toBe(1);
    expect((await q('-level:error')).length).toBe(2);
    expect((await q(`trace_id:${'c'.repeat(32)}`)).length).toBe(1);
    expect((await q('attr.user_id:42')).length).toBe(1);
    expect((await q('-attr.user_id:42')).length).toBe(2);
    expect((await q('logger:auth')).length).toBe(1);
    expect((await q('service:"no-such-service"')).length).toBe(0);
    const err = all.json.items.find((i: any) => i.severity === 'error');
    expect(err.message).toContain('[REDACTED]');
    const d = await get(api.url, `/orgs/${t.organizationId}/logs/${err.id}?occurred_at=${encodeURIComponent(err.occurred_at)}`, session);
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ id: err.id, service: 'checkout-api' });
    expect(JSON.stringify(d.json)).not.toContain(secret);
    expect((await get(api.url, `/orgs/${t.organizationId}/logs/${err.id}`, session)).status).toBe(400);
  });

  it('request validation: time range mandatory, window bounds, limit, unknown field, text search gated, cross-org scope 404', async () => {
    const t = await tenant('logval');
    const { session } = await actorIn(t.organizationId, 'engineer');
    const base = `/orgs/${t.organizationId}/logs?project=${t.projectId}&environment=${t.environmentId}`;
    const s = async (p: string) => get(api.url, p, session);
    expect((await s(base)).status).toBe(400);
    expect((await s(`${base}&from=${encodeURIComponent(new Date().toISOString())}`)).status).toBe(400);
    expect((await s(`/orgs/${t.organizationId}/logs?environment=${t.environmentId}&${win()}`)).json.code).toBe('project_required');
    expect((await s(`${base}&from=yesterday&to=now`)).json.code).toBe('invalid_time');
    expect((await s(`${base}&${win(24 * 8)}`)).json.code).toBe('window_too_large');
    const future = `from=${encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7_200_000).toISOString())}`;
    expect((await s(`${base}&${future}`)).json.code).toBe('invalid_window');
    expect((await s(`${base}&${win()}&limit=0`)).json.code).toBe('invalid_limit');
    expect((await s(`${base}&${win()}&limit=9999`)).status).toBe(200);
    const bad = await s(`${base}&${win()}&q=${encodeURIComponent('organization_id:x')}`);
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ code: 'invalid_query', position: 0 });
    expect((await s(`${base}&${win()}&q=${encodeURIComponent('a'.repeat(5000))}`)).json.code).toBe('invalid_query');
    for (const text of ['timeout', '"connection reset"']) expect((await s(`${base}&${win()}&q=${encodeURIComponent(text)}`)).json.code).toBe('text_search_unavailable');
    expect((await s(`${base}&${win()}&q=${encodeURIComponent("release:\"'; DROP TABLE log_records; --\"")}`)).status).toBe(200);
    expect((await s(`/orgs/${t.organizationId}/logs?project=${uuidv7()}&environment=${t.environmentId}&${win()}`)).status).toBe(404);
    expect((await s(`/orgs/${t.organizationId}/logs?project=${t.projectId}&environment=${uuidv7()}&${win()}`)).status).toBe(404);
    expect((await s(`/orgs/${t.organizationId}/logs?project=not-a-uuid&environment=${t.environmentId}&${win()}`)).status).toBe(404);
    expect((await s(`/orgs/${t.organizationId}/logs/histogram`)).status).toBe(404);
  });

  it('keyset pagination: 450 rows with identical occurred_at in pages of 200, no duplicates or gaps; across partition boundaries', async () => {
    const t = await tenant('logpage');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const same = new Date(Date.now() - 60_000);
    const dayStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
    await seedRows(t, 450, () => same);
    await seedRows(t, 6, (i) => new Date(dayStart.getTime() - 1000 * (i + 1)), (i) => ({ message: `boundary ${i}` })); // previous UTC day
    await seedRows(t, 6, (i) => new Date(dayStart.getTime() + 1000 * (i + 1) - 86_400_000 * 0 + 0), (i) => ({ message: `today ${i}` }));
    const w = win(30); // the window is part of the cursor's filter set: it must stay fixed while paging
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await get(api.url, url(t, `limit=200${cursor ? `&cursor=${cursor}` : ''}`, w), session);
      expect(r.status).toBe(200);
      seen.push(...r.json.items.map((x: any) => x.id));
      cursor = r.json.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(462);
    expect(new Set(seen).size).toBe(462);
    const db = await rows(t.organizationId);
    expect(new Set(seen)).toEqual(new Set(db.map((r) => r.id)));
  });

  it('chain cap: after 1000 rows the response is truncated with no cursor', async () => {
    const t = await tenant('logcap');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seedRows(t, 1100, (i) => new Date(Date.now() - 60_000 - i));
    const w = win();
    let cursor: string | null = null; let total = 0; let last: any;
    for (let i = 0; i < 10; i++) {
      last = (await get(api.url, url(t, `limit=200${cursor ? `&cursor=${cursor}` : ''}`, w), session)).json;
      if (!last.items) throw new Error(`unexpected response ${JSON.stringify(last)}`);
      total += last.items.length; cursor = last.next_cursor;
      if (!cursor) break;
    }
    expect(total).toBe(1000);
    expect(last).toMatchObject({ truncated: true, next_cursor: null });
  });

  it('cursor tamper and replay with different filters are 400 invalid_cursor', async () => {
    const t = await tenant('logcur');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await seedRows(t, 30, (i) => new Date(Date.now() - 60_000 - i * 1000));
    const w = win();
    const first = (await get(api.url, url(t, 'limit=10', w), session)).json;
    expect(first.next_cursor).toBeTruthy();
    expect((await get(api.url, url(t, `limit=10&cursor=${first.next_cursor}`, w), session)).status).toBe(200);
    expect((await get(api.url, url(t, `limit=10&level=x&q=${encodeURIComponent('level:info')}&cursor=${first.next_cursor}`, w), session)).json.code).toBe('invalid_cursor');
    expect((await get(api.url, url(t, `limit=10&q=${encodeURIComponent('service:bulk')}&cursor=${first.next_cursor}`, w), session)).json.code).toBe('invalid_cursor');
    const v = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...v, n: 0 })).toString('base64url');
    expect((await get(api.url, url(t, `limit=10&cursor=${forged}`, w), session)).json.code).toBe('invalid_cursor');
    expect((await get(api.url, url(t, 'cursor=garbage', w), session)).json.code).toBe('invalid_cursor');
  });

  it('statement timeout is 422 query_too_expensive with a hint and the pool stays usable', async () => {
    const t = await tenant('logslow');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const opts = api.app.get<LogsQueryOptions>(LOGS_QUERY_OPTIONS, { strict: false });
    const saved = { ...opts };
    Object.assign(opts, { statementTimeoutMs: 100, testSlowdownMs: 1500 }); // test seam: tiny timeout plus an in-transaction sleep
    let r;
    try { r = await get(api.url, url(t), session); } finally { Object.assign(opts, saved); }
    expect(r.status).toBe(422);
    expect(r.json.code).toBe('query_too_expensive');
    expect(r.json.detail).toMatch(/narrow/);
    expect(JSON.stringify(r.json)).not.toContain('log_records');
    for (let i = 0; i < 25; i++) expect((await get(api.url, url(t), session)).status).toBe(200);
  });

  it('tenant isolation: A never sees B logs (list, detail), B ids under A path are 404, foreign org is 404, anonymous is 401', async () => {
    const a = await tenant('logiso-a'); const b = await tenant('logiso-b');
    const ua = await actorIn(a.organizationId, 'admin'); const ub = await actorIn(b.organizationId, 'admin');
    await ingest(a, [logEv({}, { message: 'same message' })]); await ingest(b, [logEv({}, { message: 'same message' })]);
    const la = (await get(api.url, url(a), ua.session)).json.items; const lb = (await get(api.url, url(b), ub.session)).json.items;
    expect(la).toHaveLength(1); expect(lb).toHaveLength(1); expect(la[0].id).not.toBe(lb[0].id);
    expect((await get(api.url, `/orgs/${a.organizationId}/logs/${lb[0].id}?occurred_at=${encodeURIComponent(lb[0].occurred_at)}`, ua.session)).status).toBe(404);
    expect((await get(api.url, url(a), ub.session)).status).toBe(404);
    expect((await get(api.url, `/orgs/${a.organizationId}/logs?project=${b.projectId}&environment=${b.environmentId}&${win()}`, ua.session)).status).toBe(404);
    expect((await get(api.url, url(a))).status).toBe(401);
  });

  it('adversarial q: deep attribute keys, many terms, unicode and control characters are bounded 400s or empty 200s, never 5xx', async () => {
    const t = await tenant('logadv');
    const { session } = await actorIn(t.organizationId, 'viewer');
    const qs = ['attr.' + 'a'.repeat(200) + ':1', Array.from({ length: 50 }, (_, i) => `attr.k${i}:v`).join(' '), 'release:' + '日本語'.repeat(80), 'service:a\u0000b', 'level:>=', '"', '-', ':::', 'attr.a.b.c.d.e.f.g:1', 'x'.repeat(100_000).slice(0, 1500)];
    for (const q of qs) {
      const r = await get(api.url, url(t, `q=${encodeURIComponent(q)}`), session);
      expect(r.status, q.slice(0, 40)).toBeLessThan(500);
    }
    expect((await get(api.url, url(t, `q=a&q=b`), session)).status).toBe(400);
  });
});
