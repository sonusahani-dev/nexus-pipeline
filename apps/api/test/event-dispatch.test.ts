// Task 3.2 typed dispatch: EventWriterRegistry + TelemetryService.dispatch + processIngestRequest. Hermetic: own registry per test.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema, withTenant, type TenantTx } from '@nexus/database';
import { EVENT_TYPES, uuidv7, type EventType } from '@nexus/shared';
import { bootApp, dbs, event, inboxRows, pools, post, tenant, type Booted } from './helpers.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { EventWriterRegistry } from '../src/modules/telemetry/event-writer-registry.js';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import { PoisonError, processIngestRequest } from '../src/modules/telemetry/process-request.js';
import type { EventWriteContext, EventWriteOutcome, EventWriter } from '../src/modules/platform/index.js';

let api: Booted;
beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

type T = Awaited<ReturnType<typeof tenant>>;
interface Call { kind: EventType; ctx: EventWriteContext; events: unknown[]; tx: TenantTx; seq: number }

let seq = 0;
const order: EventType[] = [];
const calls: Call[] = [];
function fake(kind: EventType, o: { throws?: Error; during?: (tx: TenantTx, ctx: EventWriteContext) => Promise<void> } = {}): EventWriter & { calls: Call[] } {
  const own: Call[] = [];
  return {
    kind, calls: own,
    async store(tx, ctx, events): Promise<EventWriteOutcome> {
      const c = { kind, ctx, events, tx, seq: ++seq };
      own.push(c); calls.push(c); order.push(kind);
      if (o.during) await o.during(tx, ctx);
      if (o.throws) throw o.throws;
      return { received: events.length, inserted: events.length, duplicates: 0 };
    },
  };
}

let registry: EventWriterRegistry;
let svc: TelemetryService;
beforeEach(() => { registry = new EventWriterRegistry(); svc = new TelemetryService(new ErrorGroupingService(), registry); order.length = 0; calls.length = 0; });
afterEach(() => { for (const k of registry.enabledKinds()) registry.unregister(k); });

const errEvents = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorEvents));
const errGroups = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorGroups));
const inbox = async (t: T, id: string) => (await inboxRows(t.organizationId)).find((x) => x.id === id)!;

/** Accepts one real exception through HTTP, then rewrites the stored payload with `build(template)`. */
async function seed(t: T, build: (tpl: Record<string, any>) => unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] } });
  expect(r.status).toBe(202);
  const row = (await inbox(t, r.json.request_id));
  const tpl = (row.payload as { events: Record<string, any>[] }).events[0]!;
  const events = build(tpl);
  await withTenant(dbs.owner, t.organizationId, (tx) => tx.update(schema.ingestRequests).set({ payload: { ...(row.payload as object), events } })
    .where(and(eq(schema.ingestRequests.id, row.id), eq(schema.ingestRequests.receivedAt, row.receivedAt))));
  const fresh = await inbox(t, row.id);
  return { row: fresh, job: { requestId: fresh.id, organizationId: t.organizationId, receivedAt: fresh.receivedAt.toISOString() } };
}
const exc = (tpl: Record<string, any>, over: Record<string, any> = {}) => ({ ...tpl, eventType: 'exception', eventId: uuidv7(), ...over });
const legacy = (tpl: Record<string, any>, over: Record<string, any> = {}) => { const { eventType: _x, ...rest } = tpl; return { ...rest, eventId: uuidv7(), ...over }; };
const typed = (kind: EventType, over: Record<string, any> = {}) => ({ eventType: kind, eventId: uuidv7(), service: 'svc', occurredAt: new Date().toISOString(), ...over });
const withAll = () => { const w = { log: fake('log'), metric: fake('metric'), deployment: fake('deployment') }; Object.values(w).forEach((x) => registry.register(x)); return w; };

describe('EventWriterRegistry', () => {
  it('register/get/has/enabledKinds/unregister', () => {
    const r = new EventWriterRegistry();
    const l = fake('log'); const m = fake('metric');
    expect(r.has('log')).toBe(false); expect(r.get('log')).toBeUndefined(); expect(r.enabledKinds()).toEqual([]);
    r.register(l); r.register(m);
    expect(r.has('log')).toBe(true); expect(r.get('log')).toBe(l); expect(r.get('metric')).toBe(m);
    expect(r.enabledKinds().sort()).toEqual(['log', 'metric']);
    r.unregister('log');
    expect(r.has('log')).toBe(false); expect(r.enabledKinds()).toEqual(['metric']);
    r.unregister('log'); // idempotent
    r.register(fake('log')); // can be re-registered after unregister
    expect(r.has('log')).toBe(true);
  });
  it('a different writer for a registered kind throws; the same object is a no-op', () => {
    const r = new EventWriterRegistry();
    const a = fake('log');
    r.register(a);
    expect(() => r.register(a)).not.toThrow();
    expect(r.get('log')).toBe(a);
    expect(() => r.register(fake('log'))).toThrow(/already registered/);
    expect(r.get('log')).toBe(a);
  });
  it('a fresh TelemetryService registers the exception writer in its own default registry', () => {
    const s = new TelemetryService(new ErrorGroupingService());
    expect(s.writers.has('exception')).toBe(true);
    expect(s.writers.enabledKinds()).toEqual(['exception']);
    const s2 = new TelemetryService(new ErrorGroupingService());
    expect(s2.writers).not.toBe(s.writers);
    expect(s2.writers.get('exception')).not.toBe(s.writers.get('exception'));
  });
  it('a shared registry gets the exception writer once; a second service on it does not throw and keeps the first writer', () => {
    const r = new EventWriterRegistry();
    const a = new TelemetryService(new ErrorGroupingService(), r);
    const first = r.get('exception');
    expect(first).toBeDefined();
    expect(() => new TelemetryService(new ErrorGroupingService(), r)).not.toThrow();
    expect(r.get('exception')).toBe(first);
    expect(r.enabledKinds()).toEqual(['exception']);
    expect(a.writers).toBe(r);
  });
});

describe('dispatch routing (fake writers, real inbox row)', () => {
  it('routes mixed types to the right writers once each, in the fixed order, with ctx from the inbox row only', async () => {
    const t = await tenant('route');
    const w = withAll();
    const spy = fake('exception'); // observe exceptions too: swap the writer
    registry.unregister('exception'); registry.register(spy);
    const evil = { organization_id: uuidv7(), project_id: uuidv7(), organizationId: uuidv7(), projectId: uuidv7(), environmentId: uuidv7() };
    const { row, job } = await seed(t, (tpl) => [
      typed('deployment', evil), typed('metric', evil), typed('log', evil), exc(tpl, evil), typed('log', evil), typed('metric'),
    ]);
    const res = await processIngestRequest(dbs.worker, svc, job);
    expect(order).toEqual(['exception', 'log', 'metric', 'deployment']);
    for (const f of [spy, w.log, w.metric, w.deployment]) expect(f.calls).toHaveLength(1);
    expect(spy.calls[0]!.events).toHaveLength(1);
    expect(w.log.calls[0]!.events).toHaveLength(2);
    expect(w.metric.calls[0]!.events).toHaveLength(2);
    expect(w.deployment.calls[0]!.events).toHaveLength(1);
    for (const c of calls) {
      expect(c.ctx).toEqual({ organizationId: row.organizationId, projectId: row.projectId, environmentId: row.environmentId, requestId: row.id, receivedAt: row.receivedAt });
      expect(c.ctx.organizationId).toBe(t.organizationId);
      expect(c.ctx.projectId).toBe(t.projectId);
      for (const e of c.events as Array<Record<string, unknown>>) expect(e.eventType).toBe(c.kind);
    }
    // misleading fields are passed through untouched as data
    const logEv = w.log.calls[0]!.events[0] as Record<string, unknown>;
    expect(logEv.organization_id).toBe(evil.organization_id);
    expect(logEv.projectId).toBe(evil.projectId);
    // all writers share the one transaction
    expect(new Set(calls.map((c) => c.tx)).size).toBe(1);
    expect(res).toMatchObject({ status: 'processed', received: 6, inserted: 6, duplicates: 0 });
    expect((res as any).byKind).toEqual({
      exception: { received: 1, inserted: 1, duplicates: 0 }, log: { received: 2, inserted: 2, duplicates: 0 },
      metric: { received: 2, inserted: 2, duplicates: 0 }, deployment: { received: 1, inserted: 1, duplicates: 0 },
    });
    expect((await inbox(t, row.id)).processedAt).not.toBeNull();
    expect(await errEvents(t.organizationId)).toHaveLength(0); // fake exception writer wrote nothing
  });

  it('call order is exception, log, metric, deployment regardless of arrival order (every permutation start)', async () => {
    const t = await tenant('order');
    withAll();
    const spy = fake('exception'); registry.unregister('exception'); registry.register(spy);
    const { job } = await seed(t, (tpl) => [typed('deployment'), typed('metric'), typed('log'), exc(tpl)]);
    await processIngestRequest(dbs.worker, svc, job);
    expect(order).toEqual([...EVENT_TYPES]);
    expect(calls.map((c) => c.seq)).toEqual([...calls.map((c) => c.seq)].sort((a, b) => a - b));
  });

  it('aggregates received/inserted/duplicates/groups from writer outcomes', async () => {
    const t = await tenant('agg');
    registry.register({ kind: 'log', async store(_tx, _c, evs) { return { received: evs.length, inserted: evs.length - 1, duplicates: 1 }; } });
    registry.register({ kind: 'metric', async store(_tx, _c, evs) { return { received: evs.length, inserted: 0, duplicates: evs.length }; } });
    const { job } = await seed(t, (tpl) => [typed('log'), typed('log'), typed('log'), typed('metric'), typed('metric'), exc(tpl)]);
    const res = await processIngestRequest(dbs.worker, svc, job);
    expect(res).toMatchObject({ status: 'processed', received: 6, inserted: 3, duplicates: 3, groups: 1 });
    expect((res as any).byKind.log).toEqual({ received: 3, inserted: 2, duplicates: 1 });
    expect((res as any).byKind.metric).toEqual({ received: 2, inserted: 0, duplicates: 2 });
    expect((res as any).byKind.exception).toEqual({ received: 1, inserted: 1, duplicates: 0 });
    expect((res as any).byKind.deployment).toBeUndefined();
  });

  it('never reorders events within a kind', async () => {
    const t = await tenant('stable');
    const w = withAll();
    const ids = Array.from({ length: 12 }, () => uuidv7());
    const { job } = await seed(t, () => ids.map((id, i) => typed(i % 2 ? 'log' : 'metric', { eventId: id, n: i })));
    await processIngestRequest(dbs.worker, svc, job);
    expect((w.log.calls[0]!.events as any[]).map((e) => e.n)).toEqual([1, 3, 5, 7, 9, 11]);
    expect((w.metric.calls[0]!.events as any[]).map((e) => e.n)).toEqual([0, 2, 4, 6, 8, 10]);
  });

  it('an empty events array is processed with zero totals and no writer calls', async () => {
    const t = await tenant('empty');
    withAll();
    const { job, row } = await seed(t, () => []);
    expect(await processIngestRequest(dbs.worker, svc, job)).toMatchObject({ status: 'processed', received: 0, inserted: 0, duplicates: 0 });
    expect(calls).toHaveLength(0);
    expect((await inbox(t, row.id)).processedAt).not.toBeNull();
  });
});

describe('legacy compatibility (pre-3.2 stored shape, no eventType)', () => {
  it('stores events without eventType as exceptions', async () => {
    const t = await tenant('legacy');
    const { job, row } = await seed(t, (tpl) => [legacy(tpl), legacy(tpl), legacy(tpl, { message: 'other', type: 'TypeError', frames: [{ function: 'x', filename: 'src/o.ts', lineno: 1, inApp: true }] })]);
    expect(((row.payload as any).events as any[]).every((e) => e.eventType === undefined)).toBe(true);
    const res = await processIngestRequest(dbs.worker, svc, job);
    expect(res).toMatchObject({ status: 'processed', received: 3, inserted: 3, duplicates: 0 });
    expect((res as any).byKind).toEqual({ exception: { received: 3, inserted: 3, duplicates: 0 } });
    expect(await errEvents(t.organizationId)).toHaveLength(3);
    const gs = await errGroups(t.organizationId);
    expect(gs.reduce((n, g) => n + g.occurrenceCount, 0)).toBe(3);
    expect((await inbox(t, row.id)).processedAt).not.toBeNull();
  });

  it('a payload mixing legacy and typed exception events is stored as exceptions in one writer call', async () => {
    const t = await tenant('legacymix');
    const spyCalls: number[] = [];
    const inner = svc.writers.get('exception')!;
    registry.unregister('exception');
    registry.register({ kind: 'exception', async store(tx, ctx, evs) { spyCalls.push(evs.length); return (inner as EventWriter).store(tx, ctx, evs); } });
    const { job } = await seed(t, (tpl) => [legacy(tpl), exc(tpl), legacy(tpl), exc(tpl)]);
    const res = await processIngestRequest(dbs.worker, svc, job);
    expect(res).toMatchObject({ status: 'processed', received: 4, inserted: 4 });
    expect(spyCalls).toEqual([4]);
    expect(await errEvents(t.organizationId)).toHaveLength(4);
    expect((await errGroups(t.organizationId))[0]!.occurrenceCount).toBe(4);
  });
});

describe('failure semantics', () => {
  it('no writer for a present kind is poison and writes NOTHING (mixed exception+log is atomic)', async () => {
    const t = await tenant('nowriter');
    const { job, row } = await seed(t, (tpl) => [exc(tpl), exc(tpl), typed('log')]);
    await expect(processIngestRequest(dbs.worker, svc, job)).rejects.toBeInstanceOf(PoisonError);
    await expect(processIngestRequest(dbs.worker, svc, job)).rejects.toThrow(/no writer is registered for event type 'log'/);
    expect(await errEvents(t.organizationId)).toHaveLength(0);
    expect(await errGroups(t.organizationId)).toHaveLength(0);
    expect((await inbox(t, row.id)).processedAt).toBeNull();
  });

  it.each([
    ['non-object (string)', 'oops'], ['non-object (null)', null], ['non-object (number)', 7],
    ["eventType 'span'", { eventType: 'span', eventId: uuidv7() }], ['eventType 42', { eventType: 42, eventId: uuidv7() }],
    ['eventType null', { eventType: null, eventId: uuidv7() }],
  ])('corrupt stored event (%s) is poison and writes nothing', async (_n, bad) => {
    const t = await tenant('corrupt');
    withAll();
    const { job, row } = await seed(t, (tpl) => [exc(tpl), typed('log'), bad]);
    await expect(processIngestRequest(dbs.worker, svc, job)).rejects.toBeInstanceOf(PoisonError);
    expect(calls).toHaveLength(0);
    expect(await errEvents(t.organizationId)).toHaveLength(0);
    expect((await inbox(t, row.id)).processedAt).toBeNull();
  });

  it('inbox payload without an events array is poison', async () => {
    const t = await tenant('noarray');
    const { job, row } = await seed(t, () => []);
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.update(schema.ingestRequests).set({ payload: { nope: true } })
      .where(and(eq(schema.ingestRequests.id, row.id), eq(schema.ingestRequests.receivedAt, row.receivedAt))));
    await expect(processIngestRequest(dbs.worker, svc, job)).rejects.toBeInstanceOf(PoisonError);
  });

  it('a throwing writer after the exception writer succeeded rolls back everything (retryable); redelivery with a healthy writer is exactly once', async () => {
    const t = await tenant('rollback');
    registry.register(fake('log', { throws: new Error('boom: log store down') }));
    const { job, row } = await seed(t, (tpl) => [exc(tpl), exc(tpl), typed('log')]);
    const err = await processIngestRequest(dbs.worker, svc, job).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PoisonError);
    expect((err as Error).message).toBe('boom: log store down');
    expect(order).toEqual(['log']);
    const n = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.errorEvents).where(eq(schema.errorEvents.ingestRequestId, row.id)));
    expect(n).toHaveLength(0);
    expect(await errGroups(t.organizationId)).toHaveLength(0);
    expect((await inbox(t, row.id)).processedAt).toBeNull();

    registry.unregister('log');
    const healthy = fake('log'); registry.register(healthy);
    const res = await processIngestRequest(dbs.worker, svc, job);
    expect(res).toMatchObject({ status: 'processed', received: 3, inserted: 3 });
    expect(await errEvents(t.organizationId)).toHaveLength(2);
    expect((await errGroups(t.organizationId))[0]!.occurrenceCount).toBe(2);
    expect(healthy.calls).toHaveLength(1);
    expect((await inbox(t, row.id)).processedAt).not.toBeNull();
    expect(await processIngestRequest(dbs.worker, svc, job)).toEqual({ status: 'noop' });
    expect(await errEvents(t.organizationId)).toHaveLength(2);
  });
});

describe('idempotency and redelivery', () => {
  it('a second delivery is a noop and no writer is called again', async () => {
    const t = await tenant('noop');
    const w = withAll();
    const { job } = await seed(t, () => [typed('log'), typed('metric'), typed('deployment')]);
    expect((await processIngestRequest(dbs.worker, svc, job)).status).toBe('processed');
    expect(await processIngestRequest(dbs.worker, svc, job)).toEqual({ status: 'noop' });
    for (const f of Object.values(w)) expect(f.calls).toHaveLength(1);
  });

  it('three concurrent deliveries call each writer exactly once', async () => {
    const t = await tenant('conc');
    const w = withAll();
    const { job } = await seed(t, (tpl) => [exc(tpl), typed('log'), typed('metric'), typed('deployment')]);
    const rs = await Promise.all([1, 2, 3].map(() => processIngestRequest(dbs.worker, svc, job)));
    expect(rs.filter((r) => r.status === 'processed')).toHaveLength(1);
    expect(rs.filter((r) => r.status === 'noop')).toHaveLength(2);
    for (const f of Object.values(w)) expect(f.calls).toHaveLength(1);
    expect(await errEvents(t.organizationId)).toHaveLength(1);
  });
});

describe('tenant isolation', () => {
  it('a job naming another tenant is poison and no writer runs', async () => {
    const a = await tenant('iso-a'); const b = await tenant('iso-b');
    withAll();
    const { job } = await seed(a, () => [typed('log'), typed('metric')]);
    await expect(processIngestRequest(dbs.worker, svc, { ...job, organizationId: b.organizationId })).rejects.toBeInstanceOf(PoisonError);
    expect(calls).toHaveLength(0);
    expect((await inboxRows(a.organizationId)).find((x) => x.id === job.requestId)!.processedAt).toBeNull();
  });

  it('a writer sees only its own tenant (RLS context follows the inbox row); misleading ids in events do not change it', async () => {
    const a = await tenant('vis-a'); const b = await tenant('vis-b');
    // tenant B owns a processed group
    const bj = await seed(b, (tpl) => [exc(tpl)]);
    await processIngestRequest(dbs.worker, svc, bj.job);
    const bGroup = (await errGroups(b.organizationId))[0]!;
    expect(bGroup).toBeDefined();

    const seen: { groupsVisible: string[]; ctxOrg: string }[] = [];
    registry.register(fake('log', { during: async (tx, ctx) => {
      const gs = await tx.select().from(schema.errorGroups);
      seen.push({ groupsVisible: gs.map((g) => g.id), ctxOrg: ctx.organizationId });
    } }));
    const aj = await seed(a, (tpl) => [exc(tpl), typed('log', { organizationId: b.organizationId, organization_id: b.organizationId, projectId: b.projectId })]);
    await processIngestRequest(dbs.worker, svc, aj.job);
    const aGroup = (await errGroups(a.organizationId))[0]!;
    expect(seen).toHaveLength(1);
    expect(seen[0]!.ctxOrg).toBe(a.organizationId);
    expect(seen[0]!.groupsVisible).toContain(aGroup.id); // exception writer ran first in the same tx
    expect(seen[0]!.groupsVisible).not.toContain(bGroup.id);
    expect(seen[0]!.groupsVisible).toHaveLength(1);
    // the misleading tenancy did not leak B's data or write A's events into B
    expect(await errEvents(b.organizationId)).toHaveLength(1);
    expect(await errEvents(a.organizationId)).toHaveLength(1);
  });
});
