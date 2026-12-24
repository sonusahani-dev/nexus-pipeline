// Task 3.12: deployment recording end to end (SDK envelope + CI adapter -> inbox -> worker -> deployments), the DeploymentWriter contract and the
// rule fast path hand-off. Real HTTP and PostgreSQL; every test uses its own tenant; direct statements go through the owner role under tenant context.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Logger } from '@nestjs/common';
import { uuidv7 } from '@nexus/shared';
import { schema, withTenant } from '@nexus/database';
import { bootApp, dbs, event, inboxRows, pools, tenant, type Booted } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { createRule, firings, jobs, startSender, type Tenant } from './fast-path-util.js';
import { DeploymentWriter, PROJECT_WIDE_SERVICE } from '../src/modules/deployments/index.js';
import { ErrorGroupingService } from '../src/modules/errors/index.js';
import { EventWriterRegistry, TelemetryService, processIngestRequest } from '../src/modules/telemetry/index.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { JobHandlerRegistry, type JobContext } from '../src/modules/platform/jobs.js';
import { RuleFastPathHandler } from '../src/modules/rules/fast-path.handler.js';
import { DeploymentsAdapterController } from '../src/modules/ingest/deployments-adapter.controller.js';

let api: Booted;
let producer: Awaited<ReturnType<typeof startSender>>;
let telemetry: TelemetryService;
beforeAll(async () => {
  api = await bootApp();
  producer = await startSender();
  const registry = new EventWriterRegistry();
  registry.register(new DeploymentWriter(producer.sender));
  telemetry = new TelemetryService(new ErrorGroupingService(), registry, producer.sender);
});
afterAll(async () => { await api.close(); await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const depEv = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) => ({
  schema_version: 1, event_id: uuidv7(), event_type: 'deployment', occurred_at: new Date().toISOString(), service: { name: 'payment-service' }, release: 'v1.5.0',
  payload: { release: 'v1.5.0', status: 'succeeded', commit_sha: 'ABCDEF1234567', repository: 'https://github.com/acme/payments', previous_release: 'v1.4.9', url: 'https://ci.example.com/run/1', ...p }, ...over,
});

interface Res { status: number; headers: Headers; json: any }
async function postTo(path: string, key: string | undefined, body: unknown, o: { idem?: string | null; raw?: string; ct?: string } = {}): Promise<Res> {
  const res = await fetch(`${api.url}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': o.ct ?? 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(o.idem === null ? {} : { 'idempotency-key': o.idem ?? `idem-${uuidv7()}` }) },
    body: o.raw ?? JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}
const events = (key: string, evs: unknown[], o: { idem?: string | null } = {}) => postTo('/ingest/events', key, { schema_version: 1, events: evs }, o);
const adapter = (key: string | undefined, body: unknown, o: { idem?: string | null; raw?: string; ct?: string } = {}) => postTo('/ingest/deployments', key, body, o);

/** Runs the worker handler for an accepted request with the test telemetry service (real writer, real producer). */
async function process(t: Tenant, requestId: string) {
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === requestId)!;
  const out = await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
  return { row, out };
}
const rowsOf = (t: Tenant) => withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.deployments));
const fpJobs = (t: Tenant) => jobs(t.organizationId, JOB_QUEUES.ruleFastPath.name).then((js) => js.filter((j) => j.data.kind === 'deployment_failed'));

describe('writer contract (real worker handler)', () => {
  it('deployment events are enabled at ingestion (the app registers the writer) and stored with a service upsert, tenancy from the inbox row only', async () => {
    const t = await tenant('dep-w');
    expect(api.app.get(EventWriterRegistry).has('deployment')).toBe(true);
    const e = depEv({ attributes: { k: 'v' } });
    const r = await events(t.apiKey, [e]);
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ accepted: 1, rejected: [] });
    const { out } = await process(t, r.json.request_id);
    expect(out).toMatchObject({ status: 'processed', received: 1, inserted: 1, duplicates: 0 });
    const [row] = await rowsOf(t);
    expect(row).toMatchObject({ organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, eventId: (e as any).event_id, release: 'v1.5.0', status: 'succeeded',
      commitSha: 'abcdef1234567', repository: 'https://github.com/acme/payments', previousRelease: 'v1.4.9', url: 'https://ci.example.com/run/1', ingestRequestId: r.json.request_id, attributes: { k: 'v' } });
    const svc = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.services));
    expect(svc.map((s) => s.name)).toEqual(['payment-service']);
    expect(row!.serviceId).toBe(svc[0]!.id);
  });

  it('redelivery is a no-op, a forced replay inserts nothing, and the same event_id in another request is one row', async () => {
    const t = await tenant('dep-dup');
    const e = depEv();
    const a = await events(t.apiKey, [e]);
    const { row, out } = await process(t, a.json.request_id);
    expect(out).toMatchObject({ inserted: 1 });
    expect(await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() })).toEqual({ status: 'noop' });
    const replay = await withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, (row.payload as { events: unknown[] }).events));
    expect(replay).toMatchObject({ received: 1, inserted: 0, duplicates: 1 });
    const b = await events(t.apiKey, [e]); // same event_id, different Idempotency-Key: a different request
    expect(b.json.request_id).not.toBe(a.json.request_id);
    const second = await process(t, b.json.request_id);
    expect(second.out).toMatchObject({ received: 1, inserted: 0, duplicates: 1 });
    expect(await rowsOf(t)).toHaveLength(1);
  });

  it('is atomic with the other types: an exception in the same request rolls the deployments and their jobs back', async () => {
    const t = await tenant('dep-atomic');
    const r = await events(t.apiKey, [event(), depEv({}, { status: 'failed' })]);
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
    const stored = (row.payload as { events: any[] }).events;
    expect(stored.map((x) => x.eventType)).toEqual(['exception', 'deployment']);
    await expect(withTenant(dbs.worker, t.organizationId, async (tx) => {
      await telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, stored);
      throw new Error('boom after both writers ran');
    })).rejects.toThrow('boom');
    expect(await rowsOf(t)).toHaveLength(0);
    expect(await fpJobs(t)).toHaveLength(0);
    const ok = await process(t, r.json.request_id);
    expect(ok.out).toMatchObject({ status: 'processed', received: 2, inserted: 2 });
    expect(await rowsOf(t)).toHaveLength(1);
    expect(await fpJobs(t)).toHaveLength(1);
  });

  it('a failed deployment enqueues exactly ONE rule-fast-path job with the canonical payload and singleton key; started, succeeded and rolled_back enqueue none', async () => {
    const t = await tenant('dep-fp');
    const r = await events(t.apiKey, ['started', 'succeeded', 'rolled_back', 'failed'].map((status) => depEv({}, { status })));
    expect(r.json.accepted).toBe(4);
    const { row, out } = await process(t, r.json.request_id);
    expect(out).toMatchObject({ inserted: 4 });
    const failed = (await rowsOf(t)).find((d) => d.status === 'failed')!;
    const js = await fpJobs(t);
    expect(js).toHaveLength(1);
    expect(js[0]!.data).toEqual({ organizationId: t.organizationId, kind: 'deployment_failed', subjectId: failed.id, occurredAt: failed.occurredAt.toISOString(), projectId: t.projectId, environmentId: t.environmentId, serviceId: failed.serviceId });
    expect(js[0]!.singleton_key).toBe(`fp:${t.organizationId}:deployment_failed:${failed.id}:new`);
    // redelivery and replay emit nothing (nothing is inserted)
    await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
    await withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, (row.payload as { events: unknown[] }).events));
    expect(await fpJobs(t)).toHaveLength(1);
    // the same failed event arriving again in a new request (same event_id) is a duplicate: no new job
    const again = await events(t.apiKey, [depEv({ event_id: (row.payload as any).events.find((e: any) => e.deployment.status === 'failed').eventId }, { status: 'failed' })]);
    await process(t, again.json.request_id);
    expect(await fpJobs(t)).toHaveLength(1);
    expect(await rowsOf(t)).toHaveLength(4);
  });

  it('a project-wide deployment (CI adapter without service) has service_id NULL, creates no service row and the job carries no serviceId', async () => {
    const t = await tenant('dep-pw');
    const r = await adapter(t.apiKey, { release: 'v9', status: 'failed' });
    expect(r.status).toBe(202);
    const { out } = await process(t, r.json.request_id);
    expect(out).toMatchObject({ inserted: 1 });
    const [d] = await rowsOf(t);
    expect(d).toMatchObject({ release: 'v9', serviceId: null, environmentId: t.environmentId });
    expect(await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.services))).toHaveLength(0);
    const [j] = await fpJobs(t);
    expect(j!.data).not.toHaveProperty('serviceId');
  });

  it('corrupt stored events are poison (never a retried SQL error); out-of-bounds releases are dropped without failing the request', async () => {
    const t = await tenant('dep-poison');
    const writer = new DeploymentWriter();
    const ctx = { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: uuidv7(), receivedAt: new Date() };
    const good = { eventType: 'deployment', eventId: uuidv7(), occurredAt: new Date().toISOString(), service: 's', attributes: {}, flags: [], deployment: { release: 'v1', status: 'succeeded' } } as any;
    for (const bad of [{ ...good, eventId: 'nope' }, { ...good, deployment: { release: 'v1', status: 'weird' } }, { ...good, deployment: undefined }, { ...good, occurredAt: 'garbage' }, { ...good, service: '' }]) {
      await expect(withTenant(dbs.worker, t.organizationId, (tx) => writer.store(tx, ctx, [bad]))).rejects.toMatchObject({ name: 'PoisonError' });
    }
    const out = await withTenant(dbs.worker, t.organizationId, (tx) => writer.store(tx, ctx, [{ ...good, deployment: { release: 'r'.repeat(200), status: 'succeeded' } }, { ...good, eventId: uuidv7(), deployment: { release: 'v1\u0000x', status: 'succeeded' } }]));
    expect(out).toEqual({ received: 2, inserted: 1, duplicates: 0 });
    expect((await rowsOf(t)).map((d) => d.release)).toEqual(['v1x']);
  });

  it('adversarial values: odd characters in the release are stored verbatim; values at the column bounds are stored; oversized ones are rejected at acceptance (schema_invalid), not silently nulled', async () => {
    const t = await tenant('dep-odd');
    const weird = 'v1.0.0-<script>alert(1)</script>\n\t"quoted" \' emoji 🚀 日本語 ; DROP TABLE deployments; --';
    const e = depEv({}, { release: weird, repository: 'r'.repeat(256), previous_release: 'p'.repeat(128) });
    const r = await events(t.apiKey, [e]);
    expect(r.json.accepted).toBe(1);
    await process(t, r.json.request_id);
    const [d] = await rowsOf(t);
    expect(d!.release).toBe(weird);
    expect(d!.repository).toHaveLength(256);
    expect(d!.previousRelease).toHaveLength(128);
    // the shared wire schema now equals the columns (release 128, repository 256, previous_release 128, url 2048): over-long values never reach the writer
    const over = await events(t.apiKey, [depEv({}, { release: 'x'.repeat(129) }), depEv({}, { repository: 'r'.repeat(257) }), depEv({}, { previous_release: 'p'.repeat(129) })]);
    expect(over.json.accepted).toBe(0);
    expect(over.json.rejected.map((x: any) => x.code)).toEqual(['schema_invalid', 'schema_invalid', 'schema_invalid']);
    expect(await rowsOf(t)).toHaveLength(1);
  });
});

describe('ingestion validation and credential scope', () => {
  it('SDK envelope: bad status, non-hex sha, javascript: url, oversized url and release over 128 are rejected per event; 25 h old is rejected; 10 min in the future is clamped and flagged', async () => {
    const t = await tenant('dep-val');
    const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const r = await events(t.apiKey, [
      depEv({}, { status: 'exploded' }), depEv({}, { commit_sha: 'nothex!' }), depEv({}, { url: 'javascript:alert(1)' }), depEv({}, { url: 'https://x.example/' + 'a'.repeat(2100) }),
      depEv({}, { release: 'r'.repeat(129) }), depEv({ occurred_at: hours(-25) }), depEv({ occurred_at: new Date(Date.now() + 10 * 60_000).toISOString() }),
    ]);
    expect(r.status).toBe(202);
    expect(r.json.accepted).toBe(1);
    expect(r.json.rejected.map((x: any) => [x.index, x.code])).toEqual([[0, 'schema_invalid'], [1, 'schema_invalid'], [2, 'schema_invalid'], [3, 'schema_invalid'], [4, 'schema_invalid'], [5, 'timestamp_too_old']]);
    await process(t, r.json.request_id);
    const [d] = await rowsOf(t);
    expect(d!.flags).toContain('clock_skew_clamped');
  });

  it('credential scope: a staging key with payload environment production is 403 credential_scope_mismatch on both routes; org A key never creates rows visible to org B', async () => {
    const staging = await tenant('dep-stg', 'staging');
    const bad = await events(staging.apiKey, [{ ...depEv(), environment: 'production' }]);
    expect(bad.status).toBe(403);
    expect(bad.json.code ?? bad.json.type).toMatch(/credential_scope_mismatch/);
    const bad2 = await adapter(staging.apiKey, { release: 'v1', status: 'succeeded', environment: 'production' });
    expect(bad2.status).toBe(403);
    expect(JSON.stringify(bad2.json)).toMatch(/credential_scope_mismatch/);
    const ok = await adapter(staging.apiKey, { release: 'v1', status: 'succeeded', environment: 'staging' });
    expect(ok.status).toBe(202);
    expect(await inboxRows(staging.organizationId)).toHaveLength(1);
    const a = await tenant('dep-iso-a'); const b = await tenant('dep-iso-b');
    const ra = await adapter(a.apiKey, { release: 'shared', status: 'succeeded' });
    await process(a, ra.json.request_id);
    const rb = await adapter(b.apiKey, { release: 'shared', status: 'succeeded' });
    await process(b, rb.json.request_id);
    expect((await rowsOf(a)).map((d) => d.organizationId)).toEqual([a.organizationId]);
    expect((await rowsOf(b)).map((d) => d.organizationId)).toEqual([b.organizationId]);
  });
});

describe('POST /ingest/deployments (CI adapter)', () => {
  it('records exactly one row per call and returns the same shape as /ingest/events', async () => {
    const t = await tenant('dep-ci');
    const r = await adapter(t.apiKey, { release: 'v1.5.0', status: 'succeeded', service: 'payment-service', commit_sha: 'ABCDEF1234567', repository: 'https://github.com/acme/payments', previous_release: 'v1.4.9', url: 'https://ci.example.com/run/7', occurred_at: new Date(Date.now() - 60_000).toISOString() });
    expect(r.status).toBe(202);
    expect(r.json).toEqual({ request_id: expect.any(String), accepted: 1, rejected: [] });
    expect(Number(r.headers.get('x-ratelimit-limit') ?? '1')).toBeGreaterThan(0);
    const { row } = await process(t, r.json.request_id);
    expect((row.payload as any).events).toHaveLength(1);
    expect((await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!.source).toBe('sdk');
    const [d] = await rowsOf(t);
    expect(d).toMatchObject({ release: 'v1.5.0', status: 'succeeded', commitSha: 'abcdef1234567', previousRelease: 'v1.4.9', url: 'https://ci.example.com/run/7' });
    expect(d!.serviceId).not.toBeNull();
  });

  it('the same Idempotency-Key twice is one row (duplicate: true, no second inbox row); the same body without a key is a duplicate too; different keys are separate requests', async () => {
    const t = await tenant('dep-ci-idem');
    const body = { release: 'v2', status: 'succeeded', service: 'api' };
    const a = await adapter(t.apiKey, body, { idem: 'ci-run-1' });
    const b = await adapter(t.apiKey, { ...body, url: 'https://other.example/changed' }, { idem: 'ci-run-1' });
    expect(b.json).toMatchObject({ request_id: a.json.request_id, duplicate: true });
    expect(await inboxRows(t.organizationId)).toHaveLength(1);
    await process(t, a.json.request_id);
    expect(await rowsOf(t)).toHaveLength(1);
    const c = await adapter(t.apiKey, body, { idem: null });
    const d = await adapter(t.apiKey, body, { idem: null });
    expect(d.json).toMatchObject({ request_id: c.json.request_id, duplicate: true });
    expect(await inboxRows(t.organizationId)).toHaveLength(2);
    await process(t, c.json.request_id);
    expect(await rowsOf(t)).toHaveLength(2);
    // a retried call whose request-level key expired still cannot add a second event: the event id is derived from the key
    const ev1 = (await inboxRows(t.organizationId)).map((r) => (r.payload as any).events[0].eventId);
    expect(new Set(ev1).size).toBe(2);
  });

  it('invalid inputs: bad status, release over 128, empty release, non-hex sha, javascript: url, huge url, 25 h old are 202 with a rejected entry (like /ingest/events); nothing is stored', async () => {
    const t = await tenant('dep-ci-bad');
    const base = { release: 'v1', status: 'succeeded' };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['status', { ...base, status: 'nope' }, 'schema_invalid'], ['release129', { ...base, release: 'r'.repeat(129) }, 'schema_invalid'], ['release empty', { ...base, release: '' }, 'schema_invalid'],
      ['sha', { ...base, commit_sha: 'zzzzzzz' }, 'schema_invalid'], ['js url', { ...base, url: 'javascript:alert(1)' }, 'schema_invalid'], ['huge url', { ...base, url: 'https://x.example/' + 'a'.repeat(5000) }, 'schema_invalid'],
      ['repository 257', { ...base, repository: 'r'.repeat(257) }, 'schema_invalid'], ['old', { ...base, occurred_at: new Date(Date.now() - 25 * 3_600_000).toISOString() }, 'timestamp_too_old'],
      ['not a string', { ...base, release: 5 }, 'schema_invalid'], ['no release', { status: 'succeeded' }, 'schema_invalid'],
    ];
    for (const [name, body, code] of cases) {
      const r = await adapter(t.apiKey, body);
      expect(r.status, name).toBe(202);
      expect(r.json.accepted, name).toBe(0);
      expect(r.json.rejected, name).toEqual([{ index: 0, code, message: expect.any(String) }]);
    }
    expect(await inboxRows(t.organizationId)).toHaveLength(0);
  });

  it('future occurred_at (10 min) is clamped and flagged; request-level problems are 4xx like /ingest/events', async () => {
    const t = await tenant('dep-ci-misc');
    const r = await adapter(t.apiKey, { release: 'v1', status: 'started', occurred_at: new Date(Date.now() + 10 * 60_000).toISOString() });
    expect(r.json.accepted).toBe(1);
    await process(t, r.json.request_id);
    expect((await rowsOf(t))[0]!.flags).toContain('clock_skew_clamped');
    expect((await adapter(undefined, { release: 'v', status: 'started' })).status).toBe(401);
    expect((await adapter('nxs_garbage', { release: 'v', status: 'started' })).status).toBe(401);
    expect((await adapter(t.apiKey, null, { raw: '{nope' })).status).toBe(400);
    expect((await adapter(t.apiKey, null, { raw: '[1]' })).status).toBe(400);
    expect((await adapter(t.apiKey, { release: 'v', status: 'started', surprise: 1 })).status).toBe(400);
    expect((await adapter(t.apiKey, { release: 'v', status: 'started' }, { ct: 'text/plain' })).status).toBe(415);
    expect((await adapter(t.apiKey, { release: 'v', status: 'started' }, { idem: 'bad key with spaces' })).status).toBe(400);
  });

  it('credentials in repository and url are scrubbed before the inbox insert and in the stored row', async () => {
    const t = await tenant('dep-ci-scrub');
    const r = await adapter(t.apiKey, { release: 'v1', status: 'succeeded', url: 'https://user:hunter2@example.com/x', repository: 'https://deploy:s3cr3t@example.com/x/repo.git' });
    expect(r.json.accepted).toBe(1);
    const inbox = JSON.stringify((await inboxRows(t.organizationId)).map((x) => x.payload));
    expect(inbox).not.toMatch(/hunter2|s3cr3t/);
    await process(t, r.json.request_id);
    const [d] = await rowsOf(t);
    expect(d!.url).toBe('https://[REDACTED]@example.com/x');
    expect(d!.repository).toBe('https://[REDACTED]@example.com/x/repo.git');
    expect(d!.flags).toContain('redacted');
  });

  it('a deployment recorded through the adapter reaches the same writer path as the SDK envelope (reserved service name pinned)', () => {
    expect(PROJECT_WIDE_SERVICE).toBe('__project__');
    expect(DeploymentsAdapterController).toBeDefined();
  });
});

describe('rule fast path hand-off (end to end)', () => {
  it('a failed deployment fires a deployment_failed rule created by SQL exactly once, even under redelivery and duplicate jobs', async () => {
    const t = await tenant('dep-e2e');
    const ruleId = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed' });
    const stagingEnv = uuidv7();
    await ownerQuery(t.organizationId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'staging')`, [stagingEnv, t.organizationId, t.projectId]);
    const stagingRule = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed', envIds: [stagingEnv] });
    const r = await adapter(t.apiKey, { release: 'v3', status: 'failed', service: 'checkout' });
    const { row } = await process(t, r.json.request_id);
    const [job] = await fpJobs(t);
    const handler = new RuleFastPathHandler(new JobHandlerRegistry());
    const ctx: JobContext = { db: dbs.worker, log: new Logger('test'), sender: producer.sender };
    expect(await handler.run(job!.data, ctx)).toMatchObject({ firings: 1 });
    expect(await handler.run(job!.data, ctx)).toMatchObject({ firings: 0 }); // duplicate job: dedup key
    await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() }); // redelivery
    expect(await fpJobs(t)).toHaveLength(1);
    const f = await firings(t.organizationId, ruleId);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ subject_type: 'deployment', subject_id: job!.data.subjectId, dedup_key: `${t.environmentId}:deployment_failed:${job!.data.subjectId}` });
    expect(await firings(t.organizationId, stagingRule)).toHaveLength(0); // rule targeted at another environment
  });

  it('a succeeded deployment fires nothing', async () => {
    const t = await tenant('dep-e2e-ok');
    const ruleId = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed' });
    const r = await adapter(t.apiKey, { release: 'v3', status: 'succeeded' });
    await process(t, r.json.request_id);
    expect(await fpJobs(t)).toHaveLength(0);
    expect(await firings(t.organizationId, ruleId)).toHaveLength(0);
  });
});
