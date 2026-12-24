// Task 3.2: typed ingestion (exception/log/metric/deployment), writer-registry gating and server-side scrubbing, through real HTTP and PostgreSQL.
// Fake writers are registered on the booted app's EventWriterRegistry and ALWAYS unregistered in finally. Every test uses its own tenant.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { schema, withTenant } from '@nexus/database';
import { uuidv7, type EventType } from '@nexus/shared';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { ADMISSION_CONFIG, DEFAULT_ADMISSION_CONFIG, type AdmissionConfig } from '../src/modules/ingest/admission.config.js';
import { EventWriterRegistry, TelemetryService, processIngestRequest } from '../src/modules/telemetry/index.js';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import type { EventWriteContext } from '../src/modules/platform/event-writers.js';
import { bootApp, dbs, event, idempotencyRows, inboxRows, jobsFor, pools, post, tenant, type Booted, type SeededTenant } from './helpers.js';

let api: Booted;
let registry: EventWriterRegistry;
// Task 3.14 registers the real owners' writers (logs, deployments, ...) at startup; this file tests the 3.2 gating with FAKE writers, so the real one is removed from this app's registry (the app is closed in afterAll).
beforeAll(async () => { api = await bootApp(); registry = api.app.get(EventWriterRegistry); for (const k of registry.enabledKinds()) if (k !== 'exception') registry.unregister(k); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

// ------------------------------------------------------------------------------------------------------------- builders
const base = (type: string) => ({
  schema_version: 1, event_id: uuidv7(), event_type: type, occurred_at: new Date().toISOString(),
  service: { name: 'payment-api', version: '1.4.2' }, release: 'v1.4.2', attributes: { endpoint: '/api/payments' }, sdk: { name: 'test', version: '0' },
});
const logEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({ ...base('log'), severity: 'info', payload: { message: 'user logged in', logger: 'auth', ...p }, ...over });
const metricEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({ ...base('metric'), payload: { name: 'queue.depth', kind: 'gauge', value: 42, unit: 'items', ...p }, ...over });
const deployEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({ ...base('deployment'), payload: { release: 'v1.4.2', status: 'succeeded', commit_sha: 'ABCDEF1234567', repository: 'https://github.com/acme/payments', previous_release: 'v1.4.1', url: 'https://ci.example.com/run/1', ...p }, ...over });
const exEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => event(over, p);

type Body = { schema_version: 1; events: unknown[] };
const body = (events: unknown[]): Body => ({ schema_version: 1, events });

async function send(t: SeededTenant, events: unknown[], opts: { idempotencyKey?: string | null; url?: string } = {}) {
  return post(opts.url ?? api.url, { key: t.apiKey, body: body(events), ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}) });
}
const rowOf = async (t: SeededTenant, requestId: string) => (await inboxRows(t.organizationId)).find((r) => r.id === requestId)!;
const stored = async (t: SeededTenant, requestId: string) => ((await rowOf(t, requestId)).payload as { events: any[] }).events;
async function acceptOk(t: SeededTenant, events: unknown[]) {
  const res = await send(t, events);
  expect(res.status).toBe(202);
  const row = await rowOf(t, res.json.request_id);
  return { res, row, events: (row.payload as { events: any[] }).events, job: { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() } };
}
const telemetry = () => new TelemetryService(new ErrorGroupingService(), registry);
const process = (job: Parameters<typeof processIngestRequest>[2]) => processIngestRequest(dbs.worker, telemetry(), job);
const errorEvents = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorEvents));
const errorGroups = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorGroups));

interface Call { ctx: EventWriteContext; events: any[] }
interface Fake { kind: EventType; calls: Call[]; store: (tx: unknown, ctx: EventWriteContext, events: any[]) => Promise<{ received: number; inserted: number; duplicates: number }> }
const fakeWriter = (kind: EventType): Fake => {
  const calls: Call[] = [];
  return { kind, calls, async store(_tx, ctx, events) { calls.push({ ctx, events }); return { received: events.length, inserted: events.length, duplicates: 0 }; } };
};
/** Registers fake writers for `kinds` on the app-wide registry for the duration of `fn` and ALWAYS unregisters them. */
async function withWriters<T>(kinds: EventType[], fn: (w: Record<string, Fake>) => Promise<T>, reg: EventWriterRegistry = registry): Promise<T> {
  const ws: Record<string, Fake> = {};
  try {
    for (const k of kinds) { ws[k] = fakeWriter(k); reg.register(ws[k] as never); }
    return await fn(ws);
  } finally { for (const k of kinds) reg.unregister(k); }
}
const ALL_FAKES: EventType[] = ['log', 'metric', 'deployment'];

// ----------------------------------------------------------------------------------------------------- 1. compatibility
describe('1. backward compatibility: Phase 1 exception wire format', () => {
  it('is accepted exactly as before, stored with eventType, and processed by the real handler into error_events', async () => {
    const t = await tenant('compat');
    const e = exEv();
    expect((e as { event_type: string }).event_type).toBe('exception');
    const { res, events, job } = await acceptOk(t, [e]);
    expect(res.json).toMatchObject({ accepted: 1, rejected: [] });
    expect(res.json.duplicate).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: 'exception', eventId: e.event_id, type: 'DatabaseConnectionTimeout', severity: 'error', handled: false, service: 'payment-api', release: 'v1.4.2' });
    expect(events[0].attributes).toEqual({ endpoint: '/api/payments' });
    expect(events[0].flags).toEqual([]);

    const out = await process(job);
    expect(out).toMatchObject({ status: 'processed', received: 1, inserted: 1, duplicates: 0, groups: 1 });
    const rows = await errorEvents(t.organizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventId: e.event_id, type: 'DatabaseConnectionTimeout', message: 'Database connection timeout after 5000ms', organizationId: t.organizationId });
    expect((await rowOf(t, res.json.request_id)).processedAt).not.toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------------- 2. not enabled
describe('2. event types without a registered writer', () => {
  it('rejects valid log, metric and deployment events per event as recognized-but-not-enabled while exceptions in the batch are accepted', async () => {
    const t = await tenant('notenabled');
    for (const k of ALL_FAKES) expect(registry.has(k), `precondition: no writer for ${k}`).toBe(false);
    const res = await send(t, [exEv(), logEv(), metricEv(), deployEv(), exEv()]);
    expect(res.status).toBe(202);
    expect(res.json.accepted).toBe(2);
    expect(res.json.rejected.map((r: any) => r.index)).toEqual([1, 2, 3]);
    for (const r of res.json.rejected) { expect(r.code).toBe('unsupported_event_type'); expect(r.message).toMatch(/recognized but not enabled/); }
    expect((await stored(t, res.json.request_id)).map((e) => e.eventType)).toEqual(['exception', 'exception']);
  });

  it('a batch of ONLY not-enabled events returns 202 accepted 0 and creates no inbox row, no job and no idempotency row', async () => {
    const t = await tenant('onlynotenabled');
    const res = await send(t, [logEv(), metricEv(), deployEv()], { idempotencyKey: 'only-not-enabled-1' });
    expect(res.status).toBe(202);
    expect(res.json.accepted).toBe(0);
    expect(res.json.rejected).toHaveLength(3);
    expect(res.json.rejected.every((r: any) => r.code === 'unsupported_event_type')).toBe(true);
    expect(await inboxRows(t.organizationId)).toHaveLength(0);
    expect(await idempotencyRows(t.organizationId)).toHaveLength(0);
    expect(await jobsFor(res.json.request_id)).toHaveLength(0);
  });

  it('unknown types (span, trace, 5) are unsupported_event_type; missing event_type and non-object entries are schema_invalid', async () => {
    const t = await tenant('unknowntypes');
    const noType = exEv(); delete (noType as Record<string, unknown>).event_type;
    const res = await send(t, [exEv({ event_type: 'span' }), exEv({ event_type: 'trace' }), exEv({ event_type: 5 }), noType, 'text', 7, null, [], exEv()]);
    expect(res.status).toBe(202);
    expect(res.json.accepted).toBe(1);
    const by = Object.fromEntries(res.json.rejected.map((r: any) => [r.index, r.code]));
    expect(by).toEqual({ 0: 'unsupported_event_type', 1: 'unsupported_event_type', 2: 'unsupported_event_type', 3: 'schema_invalid', 4: 'schema_invalid', 5: 'schema_invalid', 6: 'schema_invalid', 7: 'schema_invalid' });
  });

  it('a recognized type with an invalid payload is schema_invalid even when its writer is registered', async () => {
    const t = await tenant('invalidlog');
    await withWriters(['log'], async () => {
      const res = await send(t, [logEv({}, { message: 5 }), logEv({ severity: 'loud' }), logEv()]);
      expect(res.json.accepted).toBe(1);
      expect(res.json.rejected.map((r: any) => [r.index, r.code])).toEqual([[0, 'schema_invalid'], [1, 'schema_invalid']]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------- 3. enabled
describe('3. event types with a registered writer', () => {
  it('accepts valid events of each type, stores normalized fields with eventType, then hands each writer exactly its scrubbed events', async () => {
    const t = await tenant('enabled');
    await withWriters(ALL_FAKES, async (w) => {
      const l = logEv({}, { body: { order: 'ORD-1', nested: { a: [1, 2] } } });
      const m = metricEv();
      const d = deployEv();
      const x = exEv();
      const { res, events, job } = await acceptOk(t, [l, m, d, x]);
      expect(res.json).toMatchObject({ accepted: 4, rejected: [] });
      const byType = Object.fromEntries(events.map((e) => [e.eventType, e]));
      expect(events.map((e) => e.eventType)).toEqual(['log', 'metric', 'deployment', 'exception']);
      expect(byType.log).toMatchObject({ eventId: l.event_id, severity: 'info', message: 'user logged in', logger: 'auth', body: { order: 'ORD-1', nested: { a: [1, 2] } }, service: 'payment-api' });
      expect(byType.metric).toMatchObject({ eventId: m.event_id, name: 'queue.depth', kind: 'gauge', value: 42, unit: 'items' });
      expect(byType.deployment.deployment).toEqual({ release: 'v1.4.2', status: 'succeeded', commitSha: 'abcdef1234567', repository: 'https://github.com/acme/payments', previousRelease: 'v1.4.1', url: 'https://ci.example.com/run/1' });

      const out = await process(job);
      expect(out).toMatchObject({ status: 'processed', received: 4 });
      for (const k of ALL_FAKES) {
        expect(w[k]!.calls, k).toHaveLength(1);
        expect(w[k]!.calls[0]!.events).toEqual(events.filter((e) => e.eventType === k)); // exactly its type, exactly the stored (scrubbed) form
        expect(w[k]!.calls[0]!.ctx).toMatchObject({ organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: res.json.request_id });
      }
      expect(await errorEvents(t.organizationId)).toHaveLength(1);
    });
  });

  it('applies the clock policy to every type: older than 24 h is timestamp_too_old, far future is clamped with a flag', async () => {
    const t = await tenant('clock');
    await withWriters(ALL_FAKES, async () => {
      const old = new Date(Date.now() - 25 * 3600_000).toISOString();
      const future = new Date(Date.now() + 3600_000).toISOString();
      const evs = [logEv({ occurred_at: old }), metricEv({ occurred_at: old }), deployEv({ occurred_at: old }), exEv({ occurred_at: old }),
        logEv({ occurred_at: future }), metricEv({ occurred_at: future }), deployEv({ occurred_at: future })];
      const res = await send(t, evs);
      expect(res.status).toBe(202);
      expect(res.json.accepted).toBe(3);
      expect(res.json.rejected.map((r: any) => [r.index, r.code])).toEqual([[0, 'timestamp_too_old'], [1, 'timestamp_too_old'], [2, 'timestamp_too_old'], [3, 'timestamp_too_old']]);
      const s = await stored(t, res.json.request_id);
      expect(s).toHaveLength(3);
      for (const e of s) { expect(e.flags).toContain('clock_skew_clamped'); expect(new Date(e.occurredAt).getTime()).toBeLessThan(Date.now() + 60_000); }
    });
  });

  it('applies the per-project service cardinality cap across types', async () => {
    const t = await tenant('cardinality');
    await withWriters(ALL_FAKES, async () => {
      const mk = [logEv, metricEv, deployEv, exEv];
      const evs = Array.from({ length: 52 }, (_, i) => mk[i % 4]!({ service: { name: `svc-${i}` } }));
      const res = await send(t, evs);
      expect(res.status).toBe(202);
      expect(res.json.accepted).toBe(50);
      expect(res.json.rejected.map((r: any) => [r.index, r.code])).toEqual([[50, 'service_cardinality_exceeded'], [51, 'service_cardinality_exceeded']]);
    });
  });

  it('keeps the first of duplicate event_ids within a request, also across types', async () => {
    const t = await tenant('dupid');
    await withWriters(ALL_FAKES, async () => {
      const id = uuidv7();
      const res = await send(t, [logEv({ event_id: id }, { message: 'first' }), metricEv({ event_id: id }), deployEv({ event_id: id }), logEv({ event_id: id }, { message: 'again' })]);
      expect(res.json).toMatchObject({ accepted: 1, rejected: [] });
      const s = await stored(t, res.json.request_id);
      expect(s).toHaveLength(1);
      expect(s[0]).toMatchObject({ eventType: 'log', message: 'first' });
    });
  });
});

// ----------------------------------------------------------------------------------------------------- 4. idempotency
describe('4. request-level idempotency with the new types', () => {
  it('the same Idempotency-Key twice is duplicate:true with the same request_id, one inbox row, one job, and writers run once', async () => {
    const t = await tenant('idem');
    await withWriters(ALL_FAKES, async (w) => {
      const evs = [logEv(), metricEv(), deployEv()];
      const first = await send(t, evs, { idempotencyKey: 'idem-types-1' });
      const second = await send(t, evs.map((e) => ({ ...e, event_id: uuidv7() })), { idempotencyKey: 'idem-types-1' });
      expect(first.json).toMatchObject({ accepted: 3, rejected: [] });
      expect(second.status).toBe(202);
      expect(second.json).toMatchObject({ duplicate: true, request_id: first.json.request_id, accepted: 3 });
      expect(await inboxRows(t.organizationId)).toHaveLength(1);
      expect(await idempotencyRows(t.organizationId)).toHaveLength(1);
      const jobs = await jobsFor(first.json.request_id);
      expect(jobs).toHaveLength(1);
      const row = await rowOf(t, first.json.request_id);
      const job = { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() };
      expect((await process(job)).status).toBe('processed');
      expect(await process(job)).toEqual({ status: 'noop' });
      for (const k of ALL_FAKES) expect(w[k]!.calls, k).toHaveLength(1);
    });
  });

  it('the derived body-hash key still deduplicates an identical mixed batch', async () => {
    const t = await tenant('idembody');
    await withWriters(ALL_FAKES, async () => {
      const evs = [logEv(), metricEv(), exEv(), deployEv()];
      const a = await send(t, evs, { idempotencyKey: null });
      const b = await send(t, evs, { idempotencyKey: null });
      expect(a.json.accepted).toBe(4);
      expect(b.json).toMatchObject({ duplicate: true, request_id: a.json.request_id });
      expect(await inboxRows(t.organizationId)).toHaveLength(1);
      const idem = await idempotencyRows(t.organizationId);
      expect(idem).toHaveLength(1);
      expect(idem[0]!.idempotencyKey).toMatch(/^body:[0-9a-f]{64}$/);
    });
  });
});

// -------------------------------------------------------------------------------------------------------- 5. tenancy
describe('5. tenancy', () => {
  const withTenancy = (t: SeededTenant, mk: (o: Record<string, unknown>) => any, extra: Record<string, unknown>) => mk({ organization_id: t.organizationId, project_id: t.projectId, environment: 'production', environment_id: t.environmentId, ...extra });

  it('events of every type repeating matching tenancy fields are accepted and the stored payload carries no tenancy fields', async () => {
    const t = await tenant('tenok');
    await withWriters(ALL_FAKES, async () => {
      const { res, events } = await acceptOk(t, [withTenancy(t, logEv, {}), withTenancy(t, metricEv, {}), withTenancy(t, deployEv, {}), withTenancy(t, exEv, {})]);
      expect(res.json).toMatchObject({ accepted: 4, rejected: [] });
      for (const e of events) for (const f of ['organization_id', 'organizationId', 'project_id', 'projectId', 'environment', 'environment_id', 'environmentId']) expect(e, f).not.toHaveProperty(f);
      expect(JSON.stringify(events)).not.toContain(t.organizationId);
      expect(JSON.stringify(events)).not.toContain(t.projectId);
    });
  });

  it.each([
    ['log', logEv, { organization_id: uuidv7() }],
    ['metric', metricEv, { project_id: uuidv7() }],
    ['deployment', deployEv, { environment: 'staging' }],
    ['deployment', deployEv, { environment_id: uuidv7() }],
    ['exception', exEv, { organization_id: uuidv7() }],
  ])('a mismatching tenancy field on a %s event fails the WHOLE request with 403 before anything is stored', async (_n, mk, bad) => {
    const t = await tenant('tenbad');
    await withWriters(ALL_FAKES, async () => {
      const res = await send(t, [logEv(), exEv(), (mk as (o: Record<string, unknown>) => unknown)(bad)], { idempotencyKey: 'tenant-mismatch-1' });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe('credential_scope_mismatch');
      expect(await inboxRows(t.organizationId)).toHaveLength(0);
      expect(await idempotencyRows(t.organizationId)).toHaveLength(0);
    });
  });

  it('a credential of tenant A never causes a writer call with tenant B context (two tenants, interleaved)', async () => {
    const a = await tenant('isoA');
    const b = await tenant('isoB');
    await withWriters(ALL_FAKES, async (w) => {
      const ra = await acceptOk(a, [logEv({ service: { name: 'svc-of-A' } }), metricEv({ service: { name: 'svc-of-A' } }), deployEv({ service: { name: 'svc-of-A' } })]);
      const rb = await acceptOk(b, [logEv({ service: { name: 'svc-of-B' } }), metricEv({ service: { name: 'svc-of-B' } }), deployEv({ service: { name: 'svc-of-B' } })]);
      await Promise.all([process(ra.job), process(rb.job)]);
      for (const k of ALL_FAKES) {
        expect(w[k]!.calls, k).toHaveLength(2);
        for (const c of w[k]!.calls) {
          const owner = c.events.every((e) => e.service === 'svc-of-A') ? a : b;
          expect(c.events.every((e) => e.service === (owner === a ? 'svc-of-A' : 'svc-of-B'))).toBe(true);
          expect(c.ctx.organizationId).toBe(owner.organizationId);
          expect(c.ctx.projectId).toBe(owner.projectId);
          expect(c.ctx.environmentId).toBe(owner.environmentId);
        }
      }
      // a job naming the wrong organization is poison and reaches no writer
      const before = w.log!.calls.length;
      await expect(process({ ...ra.job, organizationId: b.organizationId })).rejects.toThrow();
      expect(w.log!.calls.length).toBe(before);
    });
  });
});

// ------------------------------------------------------------------------------------------------------- 6. scrubbing
const S = {
  bearer: 'bearerSecretValue123456',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlU2lnbmF0dXJl',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  card: '4111111111111111',
  pass: 'hunter2',
  url: 'https://user:hunter2@example.com/x',
  pw: 'pw-S3cr3t-Value-01', apiKey: 'apikey-S3cr3t-Value-02', authz: 'authz-S3cr3t-Value-03', sess: 'sess-S3cr3t-Value-04', cookie: 'cookie-S3cr3t-Value-05',
  cardNo: 'cardno-S3cr3t-Value-06', cvv: 'cvv-S3cr3t-Value-07', ssn: 'ssn-S3cr3t-Value-08', pk: 'pk-S3cr3t-Value-09', ak: 'ak-S3cr3t-Value-10',
  setCookie: 'setcookie-S3cr3t-Value-11', token: 'token-S3cr3t-Value-12',
};
const SECRET_LITERALS = [S.bearer, S.jwt, S.aws, S.card, S.pass, S.pw, S.apiKey, S.authz, S.sess, S.cookie, S.cardNo, S.cvv, S.ssn, S.pk, S.ak, S.setCookie, S.token, 'user:hunter2'];
const sensitiveAttrs = () => ({
  password: S.pw, api_key: S.apiKey, Authorization: S.authz, session_id: S.sess, cookie: S.cookie, card_number: S.cardNo, cvv: S.cvv, ssn: S.ssn,
  private_key: S.pk, access_key: S.ak, 'set-cookie': S.setCookie, token: S.token,
  // clean content, must survive
  endpoint: '/api/orders', status_code: 502,
});
const patternText = `Bearer ${S.bearer} jwt=${S.jwt} aws=${S.aws} card=${S.card} url=${S.url}`;
const CLEAN_TEXT = 'GET /api/orders/ORD-2024-00917 failed with status 502 at 1731801600000 for 123e4567-e89b-42d3-a456-426614174000';
const leaks = (v: unknown): string[] => { const s = JSON.stringify(v); return SECRET_LITERALS.filter((x) => s.includes(x)); };

describe('6. scrubbing end to end', () => {
  it.each([
    ['exception', () => exEv({ attributes: sensitiveAttrs() }, { message: `${patternText}\u0000\u0007 end` })],
    ['log', () => logEv({ attributes: sensitiveAttrs() }, { message: `${patternText}\u0000\u0007 end`, body: { user: { password: S.pw, profile: { api_key: S.apiKey } }, items: [{ token: S.token }, `Bearer ${S.bearer}`, { deep: [{ cookie: S.cookie }] }], note: 'ok', jwt: S.jwt } })],
    ['metric', () => metricEv({ attributes: { ...sensitiveAttrs(), carrier: patternText } })],
    ['deployment', () => deployEv({ attributes: { ...sensitiveAttrs(), note: patternText } }, { url: S.url, repository: S.url + '/repo.git' })],
  ] as const)('%s: planted secrets never reach ingest_requests.payload, the redacted flag is set, clean content is untouched', async (type, mk) => {
    const t = await tenant(`scrub-${type}`);
    await withWriters(ALL_FAKES, async () => {
      const clean = (() => {
        const c = { exception: () => exEv({}, { message: CLEAN_TEXT }), log: () => logEv({}, { message: CLEAN_TEXT }), metric: () => metricEv(), deployment: () => deployEv() }[type]!();
        return c;
      })();
      const dirty = mk();
      const rawBody = JSON.stringify(body([dirty, clean]));
      const res = await send(t, [dirty, clean]);
      expect(res.status).toBe(202);
      expect(res.json.accepted).toBe(2);
      const row = await rowOf(t, res.json.request_id);
      const evs = (row.payload as { events: any[] }).events;
      expect(leaks(row.payload)).toEqual([]);
      const flat = JSON.stringify(row.payload);
      expect(flat).not.toContain('\\u0000');
      expect(flat).not.toContain('\\u0007');
      expect(flat).toContain('[REDACTED]');
      expect(evs[0].flags).toContain('redacted');
      expect(evs[1].flags).not.toContain('redacted');
      expect(evs[0].attributes).toMatchObject({ endpoint: '/api/orders', status_code: 502 });
      expect(evs[0].attributes.password).toBe('[REDACTED]');
      expect(evs[0].attributes['set-cookie']).toBe('[REDACTED]');
      expect(evs[0].attributes.Authorization).toBe('[REDACTED]');
      if (type === 'exception' || type === 'log') { expect(evs[0].message).toContain('Bearer [REDACTED]'); expect(evs[0].message).toContain(' end'); expect(evs[0].message).toContain('https://[REDACTED]@example.com/x'); }
      if (type === 'log') {
        expect(evs[0].body.user.password).toBe('[REDACTED]');
        expect(evs[0].body.user.profile.api_key).toBe('[REDACTED]');
        expect(evs[0].body.items[0].token).toBe('[REDACTED]');
        expect(evs[0].body.items[1]).toBe('Bearer [REDACTED]');
        expect(evs[0].body.items[2].deep[0].cookie).toBe('[REDACTED]');
        expect(evs[0].body.note).toBe('ok');
        expect(evs[1].message).toBe(CLEAN_TEXT);
      }
      if (type === 'deployment') { expect(evs[0].deployment.url).toBe('https://[REDACTED]@example.com/x'); expect(evs[0].deployment.repository).toBe('https://[REDACTED]@example.com/x/repo.git'); expect(evs[1].deployment.url).toBe('https://ci.example.com/run/1'); }
      if (type === 'exception') {
        expect(evs[1].message).toBe(CLEAN_TEXT); // epoch ms, UUID and order number untouched
        const job = { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() };
        await process(job);
        const ee = await errorEvents(t.organizationId);
        expect(ee).toHaveLength(2);
        expect(leaks(ee.map((r) => ({ m: r.message, a: r.attributes, f: r.flags })))).toEqual([]);
        const d = ee.find((r) => r.eventId === (dirty as { event_id: string }).event_id)!;
        const c = ee.find((r) => r.eventId === (clean as { event_id: string }).event_id)!;
        expect(d.flags).toContain('redacted');
        expect(c.flags).not.toContain('redacted');
        expect(c.message).toBe(CLEAN_TEXT);
        expect(d.message).not.toMatch(/[\u0000\u0007]/);
      }
      // (e) the original request bytes live nowhere else: idempotency holds only the key, the job only ids
      const idem = await idempotencyRows(t.organizationId);
      expect(JSON.stringify(idem)).not.toContain(S.pass);
      expect(leaks(idem)).toEqual([]);
      expect(JSON.stringify(idem)).not.toContain(rawBody.slice(0, 80));
      expect(leaks((await jobsFor(res.json.request_id)).map((j) => j.data))).toEqual([]);
    });
  });

  it('keeps non-secret numbers, UUIDs and order numbers inside a message of every message-bearing type', async () => {
    const t = await tenant('scrubclean');
    await withWriters(ALL_FAKES, async () => {
      const { events } = await acceptOk(t, [logEv({}, { message: CLEAN_TEXT }), exEv({}, { message: CLEAN_TEXT })]);
      expect(events.map((e) => e.message)).toEqual([CLEAN_TEXT, CLEAN_TEXT]);
      expect(events.every((e) => !e.flags.includes('redacted'))).toBe(true);
    });
  });

  it('writers receive the scrubbed form: no planted secret reaches any writer', async () => {
    const t = await tenant('scrubwriters');
    await withWriters(ALL_FAKES, async (w) => {
      const { job } = await acceptOk(t, [logEv({ attributes: sensitiveAttrs() }, { message: patternText, body: { password: S.pw, list: [`Bearer ${S.bearer}`] } }), metricEv({ attributes: sensitiveAttrs() }), deployEv({}, { url: S.url })]);
      await process(job);
      for (const k of ALL_FAKES) expect(leaks(w[k]!.calls.map((c) => c.events)), k).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------- 7. fingerprints
describe('7. fingerprint stability', () => {
  it('the same exception twice (once with an extra benign attribute) stays in one group, and a different message with the same frames does too', async () => {
    const t = await tenant('fp1');
    const { job } = await acceptOk(t, [exEv(), exEv({ attributes: { endpoint: '/api/payments', region: 'eu-west-1' } }), exEv({}, { message: 'Database connection timeout after 9000ms' })]);
    await process(job);
    const gs = await errorGroups(t.organizationId);
    expect(gs).toHaveLength(1);
    expect(gs[0]!.occurrenceCount).toBe(3);
    expect(gs[0]!.fpVersion).toBe('v1');
  });

  it('with frames, occurrences whose messages differ only in the secret value group together', async () => {
    const t = await tenant('fp2');
    const msg = (s: string) => `auth failed for Bearer ${s} and card 4111111111111111`;
    const { events, job } = await acceptOk(t, [exEv({}, { message: msg('firstSecretValueAAAA') }), exEv({}, { message: msg('secondSecretValueBBBB') }), exEv({}, { message: msg('thirdSecretValueCCCC') })]);
    expect(events.every((e) => e.flags.includes('redacted'))).toBe(true);
    await process(job);
    const gs = await errorGroups(t.organizationId);
    expect(gs).toHaveLength(1);
    expect(gs[0]!.occurrenceCount).toBe(3);
    expect(leaks(gs)).toEqual([]);
    expect(JSON.stringify(gs)).not.toMatch(/SecretValue[ABC]{4}/);
  });

  it('without frames, the redacted messages group together (and a genuinely different message does not)', async () => {
    const t = await tenant('fp3');
    const noFrames = (message: string) => exEv({}, { message, stacktrace: undefined });
    const msg = (s: string) => `login rejected for Bearer ${s}`;
    const { job } = await acceptOk(t, [noFrames(msg('firstSecretValueAAAA')), noFrames(msg('secondSecretValueBBBB')), noFrames('completely different failure mode')]);
    await process(job);
    const gs = await errorGroups(t.organizationId);
    expect(gs.map((g) => g.occurrenceCount).sort()).toEqual([1, 2]);
    expect(JSON.stringify(gs)).not.toMatch(/SecretValue[AB]{4}/);
  });
});

// ------------------------------------------------------------------------------------------------------- 8. admission
describe('8. admission counts every accepted event type', () => {
  it('log events consume the per-project event bucket like exceptions, and usage counters record them', async () => {
    const cfg: Partial<AdmissionConfig> = {
      projectEventsPerSecond: 0.0001, projectBurst: 5, orgEventsPerSecond: 1_000_000, orgBurst: 1_000_000, requestsPerSecond: 1_000_000, requestBurst: 1_000_000,
      defaultMonthlyEvents: 1_000_000_000, maxInFlight: 1_000, poolWaitingThreshold: 100_000, random: () => 0.99, usageFlushIntervalMs: 60_000,
    };
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(ADMISSION_CONFIG).useValue({ ...DEFAULT_ADMISSION_CONFIG, ...cfg }).compile();
    const app = mod.createNestApplication({ bodyParser: false, logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const t = await tenant('admission');
    let closed = false;
    try {
      app.get(EventWriterRegistry).unregister('log'); // throwaway app: drop the real logs writer so the fake below can register
      await withWriters(['log'], async () => {
        const first = await post(url, { key: t.apiKey, body: body(Array.from({ length: 5 }, () => logEv())) });
        expect(first.status).toBe(202);
        expect(first.json.accepted).toBe(5);
        const denied = await post(url, { key: t.apiKey, body: body([logEv()]) });
        expect(denied.status).toBe(429);
        expect(denied.json.code).toBe('rate_limited');
      }, app.get(EventWriterRegistry));
      await app.close(); closed = true; // shutdown flushes usage counters
      const rows = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.usageCounters));
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.eventsAccepted)).toBe(5);
    } finally { if (!closed) await app.close(); }
  });
});

