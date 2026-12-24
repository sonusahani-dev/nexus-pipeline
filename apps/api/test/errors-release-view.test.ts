// Follow-up: error group views expose firstSeenRelease / lastSeenRelease (additive; every existing field stays). Real HTTP and PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, dbs, event, inboxRows, pools, post, tenant, type Booted } from './helpers.js';
import { processIngestRequest, TelemetryService } from '../src/modules/telemetry/index.js';
import { ErrorGroupingService } from '../src/modules/errors/index.js';
import { actorIn } from './catalog-util.js';

let api: Booted;
const telemetry = new TelemetryService(new ErrorGroupingService());
beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const mk = (type: string, over: Record<string, unknown> = {}) => event(over, { type, message: `${type} happened`, stacktrace: { frames: [{ function: 'f', filename: 'src/f.ts', lineno: 1, in_app: true }] } });
async function ingest(t: Awaited<ReturnType<typeof tenant>>, evs: unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
}
const get = async (path: string, cookie: string) => { const r = await fetch(`${api.url}/api/v1${path}`, { headers: { cookie } }); return { status: r.status, json: (await r.json()) as any }; };

describe('error group views carry the release fields', () => {
  it('list and detail expose first and last seen release (null without a release) next to every existing field', async () => {
    const t = await tenant('errrel');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await ingest(t, [mk('WithRel', { release: 'v1' }), mk('NoRel', { release: undefined })]);
    await ingest(t, [mk('WithRel', { release: 'v2' })]);
    const list = await get(`/orgs/${t.organizationId}/errors`, session.cookie);
    expect(list.status).toBe(200);
    const w = list.json.items.find((i: any) => i.type === 'WithRel');
    const n = list.json.items.find((i: any) => i.type === 'NoRel');
    expect(w).toMatchObject({ firstSeenRelease: 'v1', lastSeenRelease: 'v2', status: 'unresolved', occurrenceCount: 2, environment: 'production', fpVersion: 'v1', regressed: false });
    expect(n).toMatchObject({ firstSeenRelease: null, lastSeenRelease: null });
    const d = await get(`/orgs/${t.organizationId}/errors/${w.id}`, session.cookie);
    expect(d.json.group ?? d.json).toMatchObject({ firstSeenRelease: 'v1', lastSeenRelease: 'v2' });
  });
});
