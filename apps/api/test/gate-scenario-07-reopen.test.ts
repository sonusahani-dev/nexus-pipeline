// Task 3.18, PRD mandatory scenario 7: "A resolved incident can be reopened when a qualifying regression occurs."
// The existing tests prove the halves: incidents-engine.test.ts (hand-made firing reopens a recently resolved incident; no reopen at 61 min or for false_positive /
// duplicate / no_action), errors-status-regression.test.ts (a resolved GROUP flips and enqueues error_regression) and rules-fast-path.test.ts (error_regression firing per
// cycle). This gate chains them with no hand-made rows in between: real HTTP ingest -> worker -> new-group rule -> incident, resolve through the REAL status API (session,
// CSRF, RBAC), resolve the error group, a NEW qualifying event past the 60 s grace window -> regression flip -> fast path -> engine -> the SAME incident is reopened.
// Negative chains: a resolution that is not reopen-eligible, and a resolution older than 60 minutes, open a NEW incident instead.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { actorIn, api, event, post, tenant } from './helpers.js';
import { createRule, markResolved } from './fast-path-util.js';
import { bootPipeline, count, ownerQuery, type Pipeline } from './gate-util.js';

let p: Pipeline;
beforeAll(async () => { p = await bootPipeline(); }, 120_000);
afterAll(async () => { await p?.stop(); });

type T = Awaited<ReturnType<typeof tenant>>;
const submit = async (t: T) => {
  const r = await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [event({ event_id: uuidv7() })] } });
  expect(r.status).toBe(202);
  await p.processInbox(t.organizationId);
  await p.pump(t.organizationId, { times: 2 }); // every job twice: redelivery must not matter
};
const incidents = async (t: T) => (await ownerQuery(t.organizationId, 'SELECT id, number, status, version, reopened_count, resolution_type, resolved_at FROM incidents WHERE organization_id = $1 ORDER BY number', [t.organizationId])).rows as Array<{ id: string; number: string; status: string; version: number; reopened_count: number; resolution_type: string | null; resolved_at: Date | null }>;
const groupId = async (t: T) => (await ownerQuery(t.organizationId, 'SELECT id FROM error_groups WHERE organization_id = $1', [t.organizationId])).rows[0].id as string;

async function resolveViaApi(t: T, incidentId: string, resolutionType: string): Promise<void> {
  const eng = await actorIn(t.organizationId, 'engineer');
  const inc = (await incidents(t)).find((i) => i.id === incidentId)!;
  const res = await api(p.api.url, 'POST', `/orgs/${t.organizationId}/incidents/${incidentId}/transitions`, { session: eng.session, body: { to: 'resolved', expected_version: inc.version, resolution_type: resolutionType, resolution_note: 'gate' } });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

async function setup(label: string) {
  const t = await tenant(label);
  await createRule(t.organizationId, t.projectId, { conditionType: 'new_error_group', cooldown: 60 });
  await createRule(t.organizationId, t.projectId, { conditionType: 'error_regression', cooldown: 60 });
  await submit(t);
  const [first] = await incidents(t);
  expect(first).toMatchObject({ number: '1', status: 'triggered' });
  return { t, first: first! };
}

describe('scenario 7: reopen on a qualifying regression, end to end', () => {
  it('resolved (fixed) incident + resolved error group + a new event after the grace window: the SAME incident is reopened (investigating, reopened_count 1, resolution cleared, one reopened event), no second incident', async () => {
    const { t, first } = await setup('g7-reopen');
    await resolveViaApi(t, first.id, 'fixed');
    expect((await incidents(t))[0]).toMatchObject({ status: 'resolved', resolution_type: 'fixed' });
    await markResolved(t.organizationId, await groupId(t), 120); // the group was resolved 2 minutes ago: past the 60 s regression grace window

    await submit(t); // the qualifying event: same fingerprint, occurred now
    const g = (await ownerQuery(t.organizationId, 'SELECT status, regressed, regressed_at FROM error_groups WHERE organization_id = $1', [t.organizationId])).rows[0];
    expect(g).toMatchObject({ status: 'unresolved', regressed: true });
    const all = await incidents(t);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: first.id, status: 'investigating', reopened_count: 1, resolution_type: null, resolved_at: null });
    expect(await count(t.organizationId, 'incident_events', "kind = 'reopened'")).toBe(1);
    expect(await count(t.organizationId, 'rule_firings', "dedup_key LIKE '%:regression:%'")).toBe(1);

    await p.pump(t.organizationId, { times: 3 }); // nothing unseen: replay is a no-op
    await p.processInbox(t.organizationId, 3);
    expect((await incidents(t))).toHaveLength(1);
    expect(await count(t.organizationId, 'incident_events', "kind = 'reopened'")).toBe(1);
  });

  it('an event inside the 60 s grace window of the group resolution does NOT regress: the incident stays resolved (not a qualifying regression)', async () => {
    const { t, first } = await setup('g7-grace');
    await resolveViaApi(t, first.id, 'fixed');
    await markResolved(t.organizationId, await groupId(t), 5);
    await submit(t);
    expect((await incidents(t))[0]).toMatchObject({ status: 'resolved', reopened_count: 0 });
    expect(await count(t.organizationId, 'rule_firings', "dedup_key LIKE '%:regression:%'")).toBe(0);
  });

  it.each(['false_positive', 'duplicate', 'no_action'])('a %s resolution is not reopen-eligible: the regression opens a NEW incident and leaves the resolved one resolved', async (resolution) => {
    const { t, first } = await setup(`g7-${resolution}`);
    await resolveViaApi(t, first.id, resolution);
    await markResolved(t.organizationId, await groupId(t), 120);
    await submit(t);
    const all = await incidents(t);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ id: first.id, status: 'resolved', reopened_count: 0 });
    expect(all[1]).toMatchObject({ number: '2', status: 'triggered' });
  });

  it('a resolution older than 60 minutes is outside the reopen window: a regression opens a NEW incident', async () => {
    const { t, first } = await setup('g7-window');
    await resolveViaApi(t, first.id, 'fixed');
    await ownerQuery(t.organizationId, `UPDATE incidents SET resolved_at = now() - interval '61 minutes' WHERE id = $1`, [first.id]);
    await markResolved(t.organizationId, await groupId(t), 120);
    await submit(t);
    const all = await incidents(t);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ id: first.id, status: 'resolved', reopened_count: 0 });
  });
});
