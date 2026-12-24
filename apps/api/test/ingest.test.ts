// Ingestion API integration tests: real HTTP, real PostgreSQL (non-owner roles), real pg-boss.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createPool, makeDb, schema, withTenant } from '@nexus/database';
import { NexusClient } from '@nexus-monitor/node';
import { uuidv7 } from '@nexus/shared';
import { bootApp, dbs, event, idempotencyRows, inboxRows, jobsFor, pools, post, tenant, type Booted, type SeededTenant } from './helpers.js';
import type { IngestQueue } from '../src/modules/platform/queue.js';
import { KEY_CACHE_TTL_MS } from '../src/modules/catalog/api-key.service.js';

let booted: Booted;
let a: SeededTenant;
let b: SeededTenant;
beforeAll(async () => { booted = await bootApp(); a = await tenant('a'); b = await tenant('b'); });
afterAll(async () => { await booted.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

describe('durable acceptance (ADR-004 3.1)', () => {
  it('202 only after commit: inbox row, idempotency row and a queued job all exist for the credential\'s organization', async () => {
    const e1 = event(); const e2 = event();
    const r = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [e1, e2] } });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ accepted: 2, rejected: [] });
    expect(r.headers.get('x-request-id')).toBeTruthy();
    expect(Date.parse(r.headers.get('x-nexus-server-time')!)).toBeGreaterThan(0);
    const rows = await inboxRows(a.organizationId);
    const row = rows.find((x) => x.id === r.json.request_id)!;
    expect(row).toMatchObject({ organizationId: a.organizationId, projectId: a.projectId, environmentId: a.environmentId, apiKeyId: a.apiKeyId, source: 'sdk', eventCount: 2 });
    expect(row.processedAt).toBeNull();
    const stored = (row.payload as { events: Array<{ eventId: string; type: string; frames: unknown[]; occurredAt: string }> }).events;
    expect(stored.map((s) => s.eventId).sort()).toEqual([e1.event_id, e2.event_id].sort());
    expect(stored[0]!.type).toBe('DatabaseConnectionTimeout');
    expect(stored[0]!.frames).toHaveLength(1);
    const jobs = await jobsFor(r.json.request_id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({ requestId: r.json.request_id, organizationId: a.organizationId });
    expect((await idempotencyRows(a.organizationId)).length).toBeGreaterThan(0);
  });

  it('nothing is visible to another tenant, and a tenant cannot choose its identity through the payload', async () => {
    const r = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] } });
    expect(r.status).toBe(202);
    expect((await inboxRows(b.organizationId)).some((x) => x.id === r.json.request_id)).toBe(false);
    expect((await inboxRows(a.organizationId)).some((x) => x.id === r.json.request_id)).toBe(true);
  });

  it('the ingestion credential is the only identity: tenancy fields in the payload must match it (ignored), else 403 for the whole request', async () => {
    const ok = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [{ ...event(), project_id: a.projectId, organization_id: a.organizationId, environment: 'production' }] } });
    expect(ok.status).toBe(202);
    for (const bad of [{ project_id: b.projectId }, { organization_id: b.organizationId }, { environment: 'staging' }, { environment_id: b.environmentId }]) {
      const r = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event(), { ...event(), ...bad }] } });
      expect(r.status, JSON.stringify(bad)).toBe(403);
      expect(r.json.code).toBe('credential_scope_mismatch');
    }
    const rows = await inboxRows(a.organizationId);
    expect(JSON.stringify(rows.map((x) => x.payload))).not.toContain(b.projectId);
  });

  it('request-level idempotency: the same Idempotency-Key returns the original request id; one inbox row and one job', async () => {
    const key = `idem-${uuidv7()}`;
    const body = { schema_version: 1, events: [event()] };
    const first = await post(booted.url, { key: a.apiKey, body, idempotencyKey: key });
    const second = await post(booted.url, { key: a.apiKey, body, idempotencyKey: key });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.json.request_id).toBe(first.json.request_id);
    expect(second.json.duplicate).toBe(true);
    expect((await inboxRows(a.organizationId)).filter((x) => x.id === first.json.request_id)).toHaveLength(1);
    expect(await jobsFor(first.json.request_id)).toHaveLength(1);
  });

  it('without an Idempotency-Key (for example an OTLP-style client) the key is derived from the body hash, so identical retries deduplicate', async () => {
    const body = { schema_version: 1, events: [event()] };
    const first = await post(booted.url, { key: a.apiKey, body, idempotencyKey: null });
    const second = await post(booted.url, { key: a.apiKey, body, idempotencyKey: null });
    expect(second.json.request_id).toBe(first.json.request_id);
    const different = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: null });
    expect(different.json.request_id).not.toBe(first.json.request_id);
  });

  it('idempotency keys are scoped per project: the same key under another tenant is a different request', async () => {
    const key = `shared-${uuidv7()}`;
    const ra = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: key });
    const rb = await post(booted.url, { key: b.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: key });
    expect(rb.json.request_id).not.toBe(ra.json.request_id);
    expect(rb.json.duplicate).toBeUndefined();
  });

  it('concurrent duplicates with the same key produce exactly one inbox row and one job', async () => {
    const key = `race-${uuidv7()}`;
    const body = { schema_version: 1, events: [event()] };
    const rs = await Promise.all(Array.from({ length: 6 }, () => post(booted.url, { key: a.apiKey, body, idempotencyKey: key })));
    expect(rs.every((r) => r.status === 202)).toBe(true);
    const ids = new Set(rs.map((r) => r.json.request_id));
    expect(ids.size).toBe(1);
    expect(await jobsFor([...ids][0]!)).toHaveLength(1);
  });
});

describe('atomicity: enqueue failure rolls the inbox back (no acknowledged-but-unqueued data, no orphan job)', () => {
  it('queue outage (infrastructure error) -> 503 + Retry-After, and neither the inbox row nor the idempotency key survive', async () => {
    const failing: IngestQueue = { enqueueProcessRequest: async () => { throw Object.assign(new Error('queue down'), { code: 'ECONNREFUSED' }); } };
    const local = await bootApp({ queue: failing });
    try {
      const t = await tenant('atomic');
      const key = `atomic-${uuidv7()}`;
      const r = await post(local.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: key });
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('5');
      expect(r.json.code).toBe('service_unavailable');
      expect(await inboxRows(t.organizationId)).toEqual([]);
      expect(await idempotencyRows(t.organizationId)).toEqual([]);
    } finally { await local.close(); }
  });

  it('a non-infrastructure failure after the inbox insert is a 500 (a bug), still fully rolled back and never acknowledged', async () => {
    const buggy: IngestQueue = { enqueueProcessRequest: async () => { throw new Error('logic bug'); } };
    const local = await bootApp({ queue: buggy });
    try {
      const t = await tenant('atomic2');
      const r = await post(local.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] } });
      expect(r.status).toBe(500);
      expect(await inboxRows(t.organizationId)).toEqual([]);
    } finally { await local.close(); }
  });

  it('database unavailable -> 503 problem+json with Retry-After and the process keeps serving', async () => {
    const dead = makeDb(createPool('postgres://nexus_app:wrong@127.0.0.1:1/nexus', { max: 1 }));
    const local = await bootApp({ db: dead });
    try {
      const r = await post(local.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] } });
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('5');
      expect(r.headers.get('content-type')).toContain('application/problem+json');
      expect((await fetch(`${local.url}/api/v1/health/live`)).status).toBe(200);
      expect((await fetch(`${local.url}/api/v1/health/ready`)).status).toBe(503);
    } finally { await local.close(); }
  });
});

describe('credential authentication', () => {
  it('missing, malformed, unknown and wrong-secret keys are 401 problem+json with Connection: close, before the body matters', async () => {
    const wrongSecret = `${a.apiKey.slice(0, -4)}AAAA`;
    for (const key of [undefined, 'garbage', 'nxs_production_aaaaaaaaaaaa_x', `nxs_production_zzzzzzzzzzzz_${'s'.repeat(43)}`, wrongSecret]) {
      const r = await post(booted.url, { key, body: { schema_version: 1, events: [event()] } });
      expect(r.status, String(key)).toBe(401);
      expect(r.json.code).toBe('unauthorized');
      expect(r.headers.get('connection')).toBe('close');
      expect(r.headers.get('content-type')).toContain('application/problem+json');
      expect(typeof r.json.request_id).toBe('string');
    }
  });

  it('a key for a different environment prefix is rejected (the key text itself must match the key\'s environment)', async () => {
    const staged = await tenant('staging', 'staging');
    const swapped = staged.apiKey.replace('nxs_staging_', 'nxs_production_');
    expect((await post(booted.url, { key: swapped, body: { schema_version: 1, events: [] } })).status).toBe(401);
    expect((await post(booted.url, { key: staged.apiKey, body: { schema_version: 1, events: [] } })).status).toBe(202);
  });

  it('revoked and expired keys are rejected; revocation takes effect within the cache TTL (30 s), proven with an injected clock', async () => {
    let now = Date.now();
    const local = await bootApp({ clock: { now: () => now } });
    try {
      const t = await tenant('revoke');
      const send = () => post(local.url, { key: t.apiKey, body: { schema_version: 1, events: [event({ occurred_at: new Date(now).toISOString() })] } });
      expect((await send()).status).toBe(202);
      await withTenant(dbs.owner, t.organizationId, (tx) => tx.update(schema.apiKeys).set({ status: 'revoked', revokedAt: new Date() }).where(eq(schema.apiKeys.id, t.apiKeyId)));
      expect((await send()).status).toBe(202); // still cached: bounded lag, documented
      now += KEY_CACHE_TTL_MS + 1000;
      const after = await send();
      expect(after.status).toBe(401);
      expect(after.json.detail).toMatch(/revoked/);

      const t2 = await tenant('expire');
      await withTenant(dbs.owner, t2.organizationId, (tx) => tx.update(schema.apiKeys).set({ status: 'rotating', revokeAt: new Date(now - 3_600_000) }).where(eq(schema.apiKeys.id, t2.apiKeyId)));
      const expired = await post(local.url, { key: t2.apiKey, body: { schema_version: 1, events: [] } });
      expect(expired.status).toBe(401);
      expect(expired.json.detail).toMatch(/expired/);
    } finally { await local.close(); }
  });

  it('a key in its rotation grace window (revoke_at in the future) still works', async () => {
    const t = await tenant('grace');
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.update(schema.apiKeys).set({ status: 'rotating', revokeAt: new Date(Date.now() + 3_600_000) }).where(eq(schema.apiKeys.id, t.apiKeyId)));
    expect((await post(booted.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] } })).status).toBe(202);
  });
});

describe('request limits and hostile payloads: rejected early, never a 500', () => {
  it('oversized Content-Length: 413 + Connection: close BEFORE reading; the next request on a fresh connection succeeds (no stale-socket reuse)', async () => {
    // The server answers and closes without draining the upload, so on some platforms the client sees ECONNRESET before it
    // reads the 413 (known HTTP behavior, spike S-2). Retry the probe; a real 413 must be observed within a few attempts.
    let big: Awaited<ReturnType<typeof post>> | undefined;
    for (let i = 0; i < 5 && !big; i++) {
      try { big = await post(booted.url, { key: a.apiKey, raw: Buffer.alloc(1.5 * 1024 * 1024, 120) }); } catch (e) { if ((e as { cause?: { code?: string } }).cause?.code !== 'ECONNRESET') throw e; }
    }
    expect(big?.status).toBe(413);
    expect(big!.headers.get('connection')).toBe('close');
    expect(big!.json.code).toBe('payload_too_large');
    const next = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] } });
    expect(next.status).toBe(202);
  });

  it('decompression bomb (50 MiB of zeros, ~50 KB on the wire) -> 413; invalid and truncated gzip -> 400', async () => {
    const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect((await post(booted.url, { key: a.apiKey, raw: bomb, headers: { 'content-encoding': 'gzip' } })).status).toBe(413);
    expect((await post(booted.url, { key: a.apiKey, raw: Buffer.from('not gzip'), headers: { 'content-encoding': 'gzip' } })).status).toBe(400);
    const good = gzipSync(Buffer.from(JSON.stringify({ schema_version: 1, events: [event()] })));
    expect((await post(booted.url, { key: a.apiKey, raw: good.subarray(0, good.length - 10), headers: { 'content-encoding': 'gzip' } })).status).toBe(400);
    expect((await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [event()] }, gzip: true })).status).toBe(202);
  });

  it('unsupported content-type and content-encoding -> 415; malformed JSON / shapes -> 400; unknown schema version and too many events -> 422', async () => {
    expect((await post(booted.url, { key: a.apiKey, raw: 'x', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await post(booted.url, { key: a.apiKey, raw: '{}', headers: { 'content-encoding': 'br' } })).status).toBe(415);
    for (const raw of ['{not json', '[]', 'null', '{}', '{"events":"x"}']) expect((await post(booted.url, { key: a.apiKey, raw })).status, raw).toBe(400);
    expect((await post(booted.url, { key: a.apiKey, body: { schema_version: 2, events: [] } })).status).toBe(422);
    const many = Array.from({ length: 101 }, () => event());
    const r = await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: many } });
    expect(r.status).toBe(422);
    expect(r.json.code).toBe('too_many_events');
    expect((await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: Array.from({ length: 100 }, () => event()) } })).status).toBe(202);
  });

  it('invalid Idempotency-Key -> 400', async () => {
    expect((await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [] }, idempotencyKey: 'x'.repeat(129) })).status).toBe(400);
    expect((await post(booted.url, { key: a.apiKey, body: { schema_version: 1, events: [] }, idempotencyKey: 'has space' })).status).toBe(400);
  });

  it('unknown routes and wrong methods are problem+json 404/405 (never HTML or stack traces)', async () => {
    const nf = await fetch(`${booted.url}/api/v1/nope`);
    expect(nf.status).toBe(404);
    expect(nf.headers.get('content-type')).toContain('application/problem+json');
    const m = await fetch(`${booted.url}/api/v1/ingest/events`);
    expect([404, 405]).toContain(m.status);
    expect(await m.text()).not.toMatch(/at .*\(.*:\d+:\d+\)/);
  });
});

describe('per-event rejection, clock policy and service cap (202 with a rejected list)', () => {
  it('rejects individual events with indexed codes and still accepts the valid ones; clamps future timestamps and flags late ones', async () => {
    const t = await tenant('mixed');
    const old = event({ occurred_at: new Date(Date.now() - 25 * 3600_000).toISOString() });
    const future = event({ occurred_at: new Date(Date.now() + 30 * 60_000).toISOString() });
    const late = event({ occurred_at: new Date(Date.now() - 10 * 60_000).toISOString() });
    const dup = event();
    const batch = [{ not: 'an event' }, old, event(), future, late, dup, dup, event({ event_type: 'span' }), event({ severity: 'catastrophic' })]; // 'span' is reserved (tier 2): still unsupported now that log events are enabled by task 3.14
    const r = await post(booted.url, { key: t.apiKey, body: { schema_version: 1, events: batch } });
    expect(r.status).toBe(202);
    expect(r.json.accepted).toBe(4); // the plain valid event, future (clamped), late, and dup (kept once; its repeat is dropped silently)
    const codes = Object.fromEntries(r.json.rejected.map((x: { index: number; code: string }) => [x.index, x.code]));
    expect(codes).toMatchObject({ 0: 'schema_invalid', 1: 'timestamp_too_old', 7: 'unsupported_event_type', 8: 'schema_invalid' });
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
    const stored = (row.payload as { events: Array<{ eventId: string; occurredAt: string; flags: string[] }> }).events;
    const byId = new Map(stored.map((s) => [s.eventId, s]));
    expect(byId.get(future.event_id)!.flags).toContain('clock_skew_clamped');
    expect(new Date(byId.get(future.event_id)!.occurredAt).getTime()).toBeLessThan(Date.now() + 5000);
    expect(byId.get(late.event_id)!.flags).toContain('late');
    expect(stored.filter((s) => s.eventId === dup.event_id)).toHaveLength(1);
  });

  it('service cap: the 51st service in a project is rejected with service_cardinality_exceeded; known services keep working', async () => {
    const t = await tenant('cap');
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.insert(schema.services).values(Array.from({ length: 50 }, (_, i) => ({ id: uuidv7(), organizationId: t.organizationId, projectId: t.projectId, name: `svc-${i}` }))));
    const r = await post(booted.url, { key: t.apiKey, body: { schema_version: 1, events: [event({ service: { name: 'svc-1' } }), event({ service: { name: 'brand-new' } })] } });
    expect(r.status).toBe(202);
    expect(r.json.accepted).toBe(1);
    expect(r.json.rejected).toEqual([{ index: 1, code: 'service_cardinality_exceeded', message: expect.any(String) }]);
  });
});

describe('contract with the real SDK', () => {
  it('SDK captureException -> flush -> 202; the stored event carries the SDK\'s ids, type, message and in-app frames', async () => {
    const t = await tenant('sdk');
    const client = new NexusClient({ key: t.apiKey, endpoint: booted.url, service: 'sdk-contract', release: 'v9', rootDir: process.cwd() });
    let thrown: Error | undefined;
    try { JSON.parse('{"broken": '); } catch (e) { thrown = e as Error; }
    client.captureException(thrown, { attributes: { password: 'hunter2', route: '/pay' } });
    expect(await client.flush(5000)).toBe(true);
    expect(client.stats()).toMatchObject({ sent: 1, dropped: 0 });
    await client.close(500);
    const rows = await inboxRows(t.organizationId);
    expect(rows).toHaveLength(1);
    const ev = (rows[0]!.payload as { events: Array<Record<string, any>> }).events[0]!;
    expect(ev).toMatchObject({ service: 'sdk-contract', release: 'v9', type: 'SyntaxError', handled: true, severity: 'error' });
    expect(ev.frames.some((f: { in_app: boolean; filename: string }) => f.in_app && /ingest\.test\.ts$/.test(f.filename))).toBe(true);
    expect(ev.attributes).toMatchObject({ password: '[REDACTED]', route: '/pay' });
  });
});
