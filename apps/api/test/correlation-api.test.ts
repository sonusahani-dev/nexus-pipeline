// A3 link endpoints over the real HTTP stack (task 3.11, plan A3.5 / A3.9 items 6 and 10): manual attach, tombstone remove, read-time suggestions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { actorIn, api, bootApp, pools, type Booted } from './helpers.js';
import { auditActionsOf, eventsOf, incidentById } from './incidents-support.js';
import { MIN, activeGroupLinks, ago, allLinks, crig, events, group, hex32, linkGroup, openIncident, otherProject, type CRig } from './correlation-util.js';
import { runCorrelateErrorGroup } from '../src/modules/incidents/correlation/jobs.js';
import { dbs } from './helpers.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

type Actor = Awaited<ReturnType<typeof actorIn>>;
async function world(label: string) {
  const r = await crig(label);
  return { r, owner: await actorIn(r.orgId, 'owner'), admin: await actorIn(r.orgId, 'admin'), eng: await actorIn(r.orgId, 'engineer'), viewer: await actorIn(r.orgId, 'viewer') };
}
const base = (r: CRig) => `/orgs/${r.orgId}/incidents`;
const get = (a: Actor, p: string) => api(app.url, 'GET', p, { session: a.session });
const post = (a: Actor, p: string, body: unknown) => api(app.url, 'POST', p, { session: a.session, body });
const del = (a: Actor, p: string) => api(app.url, 'DELETE', p, { session: a.session });

describe('RBAC', () => {
  it('viewer reads suggestions and links but cannot add or remove; engineer, admin and owner can; anonymous is 401', async () => {
    const w = await world('api-rbac');
    const inc = await openIncident(w.r); const g = await group(w.r);
    const linkId = await linkGroup(w.r, inc, await group(w.r));
    expect((await get(w.viewer, `${base(w.r)}/${inc}/related-candidates`)).status).toBe(200);
    expect((await get(w.viewer, `${base(w.r)}/${inc}/links`)).status).toBe(200);
    const addBody = { kind: 'error_group', ref_id: g, expected_version: 1 };
    const denied = await post(w.viewer, `${base(w.r)}/${inc}/links`, addBody);
    expect(denied.status).toBe(403);
    expect((await del(w.viewer, `${base(w.r)}/${inc}/links/${linkId}`)).status).toBe(403);
    expect(await activeGroupLinks(w.r, g)).toHaveLength(0);
    expect((await api(app.url, 'GET', `${base(w.r)}/${inc}/related-candidates`)).status).toBe(401);
    for (const [i, a] of [w.eng, w.admin, w.owner].entries()) {
      const gi = await group(w.r);
      const res = await post(a, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: gi, expected_version: 1 + i });
      expect(res.status, `role ${i}`).toBe(201);
    }
  });

  it('cross-tenant: every one of the three routes answers 404 for another tenant (own org URL and foreign org URL)', async () => {
    const a = await world('api-xt-a'); const b = await world('api-xt-b');
    const inc = await openIncident(a.r); const g = await group(a.r); const link = await linkGroup(a.r, inc, g);
    const gB = await group(b.r);
    const mine = base(b.r);
    expect((await get(b.owner, `${mine}/${inc}/related-candidates`)).status).toBe(404);
    expect((await post(b.owner, `${mine}/${inc}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 })).status).toBe(404);
    expect((await del(b.owner, `${mine}/${inc}/links/${link}`)).status).toBe(404);
    expect((await get(b.owner, `${base(a.r)}/${inc}/related-candidates`)).status).toBe(404); // foreign org URL: not a member
    expect((await post(b.owner, `${base(a.r)}/${inc}/links`, { kind: 'error_group', ref_id: gB, expected_version: 1 })).status).toBe(404);
    expect((await del(b.owner, `${base(a.r)}/${inc}/links/${link}`)).status).toBe(404);
    // a foreign group id inside an own incident is 404 too
    const incB = await openIncident(b.r);
    expect((await post(b.owner, `${mine}/${incB}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 })).status).toBe(404);
    expect((await activeGroupLinks(a.r, g))).toHaveLength(1);
  });
});

describe('POST /incidents/:id/links (manual attach)', () => {
  it('attaches with reason manual, writes timeline event, audit row and bumps the version; the link shows in GET links with evidence {note}', async () => {
    const w = await world('api-add');
    const inc = await openIncident(w.r); const g = await group(w.r);
    const res = await post(w.eng, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: g, note: 'same customer report', expected_version: 1 });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ kind: 'error_group', ref_id: g, reason: 'manual', correlator: 'manual', correlator_version: 1, evidence: { note: 'same customer report' }, added_by_type: 'user', removed_at: null });
    expect((await incidentById(w.r.orgId, inc)).version).toBe(2);
    expect((await auditActionsOf(w.r.orgId, inc))).toEqual(['incident.link_added']);
    const ev = (await eventsOf(w.r.orgId, inc)).filter((e) => e.kind === 'link_attached');
    expect(ev).toHaveLength(1);
    expect(ev[0]!).toMatchObject({ actorType: 'user', actorId: w.eng.id });
    const list = await get(w.viewer, `${base(w.r)}/${inc}/links`);
    expect(list.json.items.filter((l: { ref_id: string }) => l.ref_id === g)).toHaveLength(1);
  });

  it('is idempotent for a group already linked here (201, no second row, no second event or audit row)', async () => {
    const w = await world('api-add-idem');
    const inc = await openIncident(w.r); const g = await group(w.r);
    const first = await post(w.eng, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 });
    const second = await post(w.eng, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: g, expected_version: 2 });
    expect(second.status).toBe(201);
    expect(second.json.id).toBe(first.json.id);
    expect(await activeGroupLinks(w.r, g)).toHaveLength(1);
    expect(await auditActionsOf(w.r.orgId, inc)).toEqual(['incident.link_added']);
  });

  it('error contract: 400 strict body, 422 invalid_link_kind, 404 unknown or foreign group and group of another project, 422 other environment, 409 version_conflict, 409 incident_closed', async () => {
    const w = await world('api-add-err');
    const inc = await openIncident(w.r); const g = await group(w.r);
    const url = `${base(w.r)}/${inc}/links`;
    expect((await post(w.eng, url, {})).status).toBe(400);
    expect((await post(w.eng, url, { kind: 'error_group', ref_id: g, expected_version: 1, organization_id: w.r.orgId })).status).toBe(400);
    expect((await post(w.eng, url, { kind: 'error_group', ref_id: 'nope', expected_version: 1 })).status).toBe(400);
    for (const kind of ['deployment', 'rule_firing', 'trace', 'whatever']) {
      const r = await post(w.eng, url, { kind, ref_id: g, expected_version: 1 });
      expect(r.status, kind).toBe(422); expect(r.json.code).toBe('invalid_link_kind');
    }
    expect((await post(w.eng, url, { kind: 'error_group', ref_id: uuidv7(), expected_version: 1 })).status).toBe(404);
    const p2 = await otherProject(w.r);
    const alien = await group(w.r, { serviceId: p2.serviceId, projectId: p2.projectId, environmentId: p2.envId });
    expect((await post(w.eng, url, { kind: 'error_group', ref_id: alien, expected_version: 1 })).status).toBe(404);
    const staging = await group(w.r, { environmentId: w.r.envId2 });
    const env = await post(w.eng, url, { kind: 'error_group', ref_id: staging, expected_version: 1 });
    expect(env.status).toBe(422); expect(env.json.code).toBe('subject_scope_mismatch');
    const stale = await post(w.eng, url, { kind: 'error_group', ref_id: g, expected_version: 7 });
    expect(stale.status).toBe(409); expect(stale.json).toMatchObject({ code: 'version_conflict', current_version: 1 });
    const closed = await openIncident(w.r, { status: 'resolved' });
    const c = await post(w.eng, `${base(w.r)}/${closed}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 });
    expect(c.status).toBe(409); expect(c.json.code).toBe('incident_closed');
    expect(await allLinks(w.r)).toHaveLength(0);
    expect(await auditActionsOf(w.r.orgId)).toEqual([]);
  });

  it('409 already_linked when the group is active in another open incident: the response names that incident number; nothing is written', async () => {
    const w = await world('api-add-409');
    const i1 = await openIncident(w.r, { number: 1 }); const i2 = await openIncident(w.r, { number: 2 }); const g = await group(w.r);
    await linkGroup(w.r, i1, g);
    const res = await post(w.eng, `${base(w.r)}/${i2}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: 'already_linked', incident_number: 1, incident_id: i1 });
    expect(res.json.detail ?? res.json.message ?? '').toContain('#1');
    expect(await activeGroupLinks(w.r, g)).toHaveLength(1);
    expect((await incidentById(w.r.orgId, i2)).version).toBe(1);
  });

  it('concurrent manual attaches of one group to two incidents: exactly one 201, the rest 409 already_linked', async () => {
    const w = await world('api-add-race');
    const i1 = await openIncident(w.r, { number: 1 }); const i2 = await openIncident(w.r, { number: 2 }); const g = await group(w.r);
    const out = await Promise.all([i1, i2, i1, i2, i1, i2].map((i) => post(w.eng, `${base(w.r)}/${i}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 })));
    expect(out.map((o) => o.status).sort()).toEqual([201, 409, 409, 409, 409, 409]); // losers: already_linked (other incident) or version_conflict (same incident, stale expected_version)
    expect(out.filter((o) => o.status === 409).every((o) => ['already_linked', 'version_conflict'].includes(o.json.code))).toBe(true);
    expect(await activeGroupLinks(w.r, g)).toHaveLength(1);
  });
});

describe('DELETE /incidents/:id/links/:linkId (tombstone)', () => {
  it('sets removed_at/removed_by, keeps the row, writes link_detached and audit, bumps the version, and is idempotent', async () => {
    const w = await world('api-del');
    const inc = await openIncident(w.r); const g = await group(w.r); const link = await linkGroup(w.r, inc, g);
    const res = await del(w.eng, `${base(w.r)}/${inc}/links/${link}`);
    expect(res.status).toBe(204);
    const row = (await allLinks(w.r, inc))[0]!;
    expect(row.removedAt).not.toBeNull();
    expect(row.removedBy).toBe(w.eng.id);
    expect(await auditActionsOf(w.r.orgId, inc)).toEqual(['incident.link_removed']);
    expect((await eventsOf(w.r.orgId, inc)).map((e) => e.kind)).toEqual(['link_detached']);
    expect((await incidentById(w.r.orgId, inc)).version).toBe(2);
    expect((await del(w.eng, `${base(w.r)}/${inc}/links/${link}`)).status).toBe(204);
    expect(await auditActionsOf(w.r.orgId, inc)).toEqual(['incident.link_removed']); // not twice
    const visible = await get(w.viewer, `${base(w.r)}/${inc}/links`);
    expect(visible.json.items).toHaveLength(0);
    expect((await get(w.viewer, `${base(w.r)}/${inc}/links?include_removed=true`)).json.items).toHaveLength(1);
  });

  it('404 for a link of another incident, an unknown link or malformed ids', async () => {
    const w = await world('api-del-404');
    const i1 = await openIncident(w.r); const i2 = await openIncident(w.r); const link = await linkGroup(w.r, i1, await group(w.r));
    expect((await del(w.eng, `${base(w.r)}/${i2}/links/${link}`)).status).toBe(404);
    expect((await del(w.eng, `${base(w.r)}/${i1}/links/${uuidv7()}`)).status).toBe(404);
    expect((await del(w.eng, `${base(w.r)}/${i1}/links/not-a-uuid`)).status).toBe(404);
    expect((await allLinks(w.r, i1))[0]!.removedAt).toBeNull();
  });

  it('tombstone permanence: after a human removes an engine-made link, the correlator job does not re-add it; a human may restore it via POST', async () => {
    const w = await world('api-del-perm'); const now = new Date(); const trace = hex32();
    const inc = await openIncident(w.r, { at: ago(MIN, now) });
    const a = await group(w.r, { serviceId: w.r.svc.payments, lastSeenAt: ago(MIN, now) }); await linkGroup(w.r, inc, a); await events(w.r, a, [{ at: ago(MIN, now), trace }]);
    const g = await group(w.r, { serviceId: w.r.svc.checkout }); await events(w.r, g, [{ at: ago(30_000, now), trace }]);
    expect((await runCorrelateErrorGroup(dbs.worker, { organizationId: w.r.orgId, groupId: g }, now)).kind).toBe('attached');
    const link = (await activeGroupLinks(w.r, g))[0]!;
    expect(link.reason).toBe('same_trace');
    expect((await del(w.eng, `${base(w.r)}/${inc}/links/${link.id}`)).status).toBe(204);
    expect((await runCorrelateErrorGroup(dbs.worker, { organizationId: w.r.orgId, groupId: g }, now)).kind).toBe('none');
    expect(await activeGroupLinks(w.r, g)).toHaveLength(0);
    const version = (await incidentById(w.r.orgId, inc)).version;
    const back = await post(w.eng, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: g, expected_version: version });
    expect(back.status).toBe(201);
    expect(back.json.id).toBe(link.id);
    expect(back.json.removed_at).toBeNull();
    expect(await activeGroupLinks(w.r, g)).toHaveLength(1);
    expect((await auditActionsOf(w.r.orgId, inc)).filter((x) => x === 'incident.link_added')).toHaveLength(1);
  });

  it('the rule-fired link of the incident origin can be removed too (human decision)', async () => {
    const w = await world('api-del-origin');
    const inc = await openIncident(w.r); const link = await linkGroup(w.r, inc, await group(w.r));
    expect((await del(w.admin, `${base(w.r)}/${inc}/links/${link}`)).status).toBe(204);
  });
});

describe('GET /incidents/:id/related-candidates (read-time suggestions)', () => {
  it('lists unlinked groups whose first event is within 60 s of the incident onset, with onset delta; excludes linked, tombstoned, other-environment and far-away groups; never mutates', async () => {
    const w = await world('api-rel'); const onset = new Date(Date.now() - 10 * MIN);
    const inc = await openIncident(w.r, { at: onset });
    const near = await group(w.r, { serviceId: w.r.svc.checkout, firstSeenAt: new Date(onset.getTime() + 30_000) });
    const exact = await group(w.r, { serviceId: w.r.svc.db, firstSeenAt: new Date(onset.getTime() - 60_000) });
    const far = await group(w.r, { firstSeenAt: new Date(onset.getTime() + 61_000) });
    const linked = await group(w.r, { firstSeenAt: onset }); await linkGroup(w.r, inc, linked);
    const removed = await group(w.r, { firstSeenAt: onset }); await linkGroup(w.r, inc, removed, true);
    const elsewhere = await group(w.r, { firstSeenAt: onset }); await linkGroup(w.r, await openIncident(w.r), elsewhere);
    const staging = await group(w.r, { firstSeenAt: onset, environmentId: w.r.envId2 });
    const beforeLinks = (await allLinks(w.r)).length; const beforeVersion = (await incidentById(w.r.orgId, inc)).version; const beforeEvents = (await eventsOf(w.r.orgId, inc)).length; const beforeAudit = (await auditActionsOf(w.r.orgId)).length;
    const res = await get(w.viewer, `${base(w.r)}/${inc}/related-candidates`);
    expect(res.status).toBe(200);
    const ids = res.json.items.map((i: { group: { id: string } }) => i.group.id);
    expect(ids).toEqual([near, exact]);
    expect(res.json.items[0]).toMatchObject({ reason: 'same_onset', onset_delta_seconds: 30, group: { id: near, service_name: 'checkout', status: 'unresolved' } });
    expect(res.json.items[1].onset_delta_seconds).toBe(-60);
    for (const x of [far, linked, removed, elsewhere, staging]) expect(ids).not.toContain(x);
    for (let i = 0; i < 3; i++) await get(w.viewer, `${base(w.r)}/${inc}/related-candidates`);
    expect((await allLinks(w.r)).length).toBe(beforeLinks);
    expect((await incidentById(w.r.orgId, inc)).version).toBe(beforeVersion);
    expect((await eventsOf(w.r.orgId, inc)).length).toBe(beforeEvents);
    expect((await auditActionsOf(w.r.orgId)).length).toBe(beforeAudit);
    expect((await get(w.viewer, `${base(w.r)}/${inc}/related-candidates?limit=1`)).json.items).toHaveLength(1);
    for (const bad of ['0', '51', 'x', '1.5']) expect((await get(w.viewer, `${base(w.r)}/${inc}/related-candidates?limit=${bad}`)).status, bad).toBe(400);
    expect((await get(w.viewer, `${base(w.r)}/not-a-uuid/related-candidates`)).status).toBe(404);
  });

  it('suggestions are not attachments: after the suggestion call the group still has no link, and a manual attach from the suggestion works', async () => {
    const w = await world('api-rel-manual'); const onset = new Date(Date.now() - 5 * MIN);
    const inc = await openIncident(w.r, { at: onset });
    const g = await group(w.r, { firstSeenAt: onset });
    const list = await get(w.eng, `${base(w.r)}/${inc}/related-candidates`);
    expect(list.json.items.map((i: { group: { id: string } }) => i.group.id)).toEqual([g]);
    expect(await activeGroupLinks(w.r, g)).toHaveLength(0);
    expect((await post(w.eng, `${base(w.r)}/${inc}/links`, { kind: 'error_group', ref_id: g, expected_version: 1 })).status).toBe(201);
    expect((await get(w.eng, `${base(w.r)}/${inc}/related-candidates`)).json.items).toEqual([]);
  });
});
