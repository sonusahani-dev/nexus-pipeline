// Task 3.18, PRD mandatory scenario 2: "Duplicate event submissions do not create duplicate logical events or incidents."
// End to end over the REAL chain on real PostgreSQL: HTTP ingest (request-level idempotency) -> inbox -> worker (event-level dedup, grouping) -> rule-fast-path ->
// process-rule-firing (incident engine). Existing tests prove each layer separately (ingest.test.ts, worker.test.ts, rules-fast-path.test.ts, incidents-engine.test.ts);
// what no test showed was the WHOLE chain with the same logical event submitted every way a client can: same key, a new key, no key (body hash), concurrently, and with
// every job delivered more than once. Also all four event types (exception, log, metric, deployment) through the real writers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { event, inboxRows, post, tenant } from './helpers.js';
import { createRule } from './fast-path-util.js';
import { bootPipeline, count, jobs, ownerQuery, type Pipeline } from './gate-util.js';

let p: Pipeline;
beforeAll(async () => { p = await bootPipeline(); }, 120_000);
afterAll(async () => { await p?.stop(); });

const base = (type: string, id: string) => ({ schema_version: 1, event_id: id, event_type: type, occurred_at: new Date().toISOString(), service: { name: 'payment-api', version: '1.4.2' }, release: 'v1.4.2', attributes: { endpoint: '/x' }, sdk: { name: 'test', version: '0' } });

describe('scenario 2: duplicate submissions create no duplicate events and no duplicate incident', () => {
  it('the same exception submitted with the same key, a different key, no key (body hash) and concurrently, with every job delivered 3 times: 1 event, 1 group, 1 firing, 1 incident', async () => {
    const t = await tenant('g2-exc');
    await createRule(t.organizationId, t.projectId, { cooldown: 600 });
    const ev = event({ event_id: uuidv7() });
    const body = { schema_version: 1, events: [ev] };
    const K = `k-${uuidv7()}`;
    const first = await post(p.api.url, { key: t.apiKey, body, idempotencyKey: K });
    expect(first.status).toBe(202);
    const sameKey = await post(p.api.url, { key: t.apiKey, body, idempotencyKey: K });
    expect(sameKey.status).toBe(202);
    expect(sameKey.json.duplicate).toBe(true);
    expect(sameKey.json.request_id).toBe(first.json.request_id);
    const newKey = await post(p.api.url, { key: t.apiKey, body, idempotencyKey: `k2-${uuidv7()}` }); // a NEW request carrying the same logical event
    expect(newKey.status).toBe(202);
    expect(newKey.json.request_id).not.toBe(first.json.request_id);
    const noKey = await Promise.all(Array.from({ length: 5 }, () => post(p.api.url, { key: t.apiKey, body, idempotencyKey: null }))); // derived body-hash key, 5 concurrent
    expect(noKey.every((r) => r.status === 202)).toBe(true);
    expect(new Set(noKey.map((r) => r.json.request_id)).size).toBe(1);

    expect((await inboxRows(t.organizationId)).length).toBe(3); // K, K2, body-hash: duplicates collapsed at the request level
    expect(await p.processInbox(t.organizationId, 3)).toBe(3); // each request delivered 3 times concurrently (at-least-once)
    expect(await count(t.organizationId, 'error_events')).toBe(1); // event-level dedup across the 3 requests
    const groups = (await ownerQuery(t.organizationId, 'SELECT occurrence_count FROM error_groups WHERE organization_id = $1', [t.organizationId])).rows;
    expect(groups).toHaveLength(1);
    expect(Number(groups[0].occurrence_count)).toBe(1);

    expect((await jobs(t.organizationId, 'rule-fast-path')).length).toBe(1); // only the request that created the group enqueued the fast path
    await p.pump(t.organizationId, { times: 3 });
    expect(await count(t.organizationId, 'rule_firings')).toBe(1);
    expect(await count(t.organizationId, 'incidents')).toBe(1);
    expect(await count(t.organizationId, 'incident_events', "kind = 'created'")).toBe(1);
    expect(await count(t.organizationId, 'incident_links', 'removed_at IS NULL')).toBeLessThanOrEqual(2); // one group (+ firing link at most)
    // a second full replay of the pipeline changes nothing
    await p.pump(t.organizationId, { times: 2 });
    expect(await count(t.organizationId, 'incidents')).toBe(1);
  });

  it('a later submission of the same exception event under a new request id after the incident exists adds no event, no firing, no incident', async () => {
    const t = await tenant('g2-late');
    await createRule(t.organizationId, t.projectId, { cooldown: 600 });
    const ev = event({ event_id: uuidv7() });
    expect((await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [ev] } })).status).toBe(202);
    await p.processInbox(t.organizationId); await p.pump(t.organizationId);
    expect(await count(t.organizationId, 'incidents')).toBe(1);
    for (let i = 0; i < 3; i++) expect((await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [ev] } })).status).toBe(202);
    await p.processInbox(t.organizationId, 2); await p.pump(t.organizationId, { times: 2 });
    expect(await count(t.organizationId, 'error_events')).toBe(1);
    expect(await count(t.organizationId, 'rule_firings')).toBe(1);
    expect(await count(t.organizationId, 'incidents')).toBe(1);
    expect(Number((await ownerQuery(t.organizationId, 'SELECT occurrence_count FROM error_groups WHERE organization_id = $1', [t.organizationId])).rows[0].occurrence_count)).toBe(1);
  });

  it('log, metric and deployment events: the same event ids submitted in 3 requests and processed 3 times each are stored once (real writers)', async () => {
    const t = await tenant('g2-types');
    const logEv = { ...base('log', uuidv7()), severity: 'info', payload: { message: 'user logged in', logger: 'auth' } };
    const metricEv = { ...base('metric', uuidv7()), payload: { name: 'queue.depth', kind: 'gauge', value: 42, unit: 'items' } };
    const deployEv = { ...base('deployment', uuidv7()), payload: { release: 'v1.4.2', status: 'succeeded', commit_sha: 'ABCDEF1234567', repository: 'https://github.com/acme/payments' } };
    for (let i = 0; i < 3; i++) {
      const r = await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [logEv, metricEv, deployEv] }, idempotencyKey: `g2t-${uuidv7()}` });
      expect(r.status).toBe(202);
      expect(r.json.accepted).toBe(3);
    }
    expect(await p.processInbox(t.organizationId, 3)).toBe(3);
    expect(await count(t.organizationId, 'log_records')).toBe(1);
    expect(await count(t.organizationId, 'metric_points')).toBe(1);
    expect(await count(t.organizationId, 'deployments')).toBe(1);
  });

  it('two distinct events of one new fingerprint in one burst still open exactly one incident (distinct events are not duplicates, one logical error)', async () => {
    const t = await tenant('g2-burst');
    await createRule(t.organizationId, t.projectId, { cooldown: 600 });
    const evs = Array.from({ length: 6 }, () => event({ event_id: uuidv7() }));
    await Promise.all(evs.map((e) => post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [e] } })));
    await p.processInbox(t.organizationId, 2); await p.pump(t.organizationId, { times: 2 });
    expect(await count(t.organizationId, 'error_events')).toBe(6);
    expect(await count(t.organizationId, 'error_groups')).toBe(1);
    expect(await count(t.organizationId, 'rule_firings')).toBe(1);
    expect(await count(t.organizationId, 'incidents')).toBe(1);
  });
});
