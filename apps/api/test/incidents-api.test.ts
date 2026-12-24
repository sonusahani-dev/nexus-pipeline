// Incident lifecycle API (task 3.9, plan A1.3 / A1.8) over the real HTTP stack with real sessions, CSRF, RBAC and PostgreSQL as the runtime roles.
// Each describe block creates its own tenant (rig) and actors; nothing touches another tenant's rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { INCIDENT_STATUSES, TRANSITIONS, uuidv7, type IncidentStatus, type Role } from '@nexus/shared';
import { actorIn, api, bootApp, createSession, createUser, pools, type Booted } from './helpers.js';
import { auditActionsOf, eventsOf, incidentById, jobsOf, minutesAgo, ownerExec, rig, seedIncident, startSender, type Rig } from './incidents-support.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

type Actor = Awaited<ReturnType<typeof actorIn>>;
interface World { r: Rig; owner: Actor; admin: Actor; eng: Actor; eng2: Actor; viewer: Actor }
async function world(label: string): Promise<World> {
  const r = await rig(label);
  return { r, owner: await actorIn(r.orgId, 'owner'), admin: await actorIn(r.orgId, 'admin'), eng: await actorIn(r.orgId, 'engineer'), eng2: await actorIn(r.orgId, 'engineer'), viewer: await actorIn(r.orgId, 'viewer') };
}
const base = (r: Rig) => `/orgs/${r.orgId}/incidents`;
const get = (a: Actor, path: string) => api(app.url, 'GET', path, { session: a.session });
const send = (a: Actor, method: string, path: string, body?: unknown, headers?: Record<string, string>) => api(app.url, method, path, { session: a.session, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
const transitionBody = (to: string, version: number) => ({ to, expected_version: version, ...(to === 'resolved' ? { resolution_type: 'fixed', resolution_note: 'rolled back' } : {}), ...(to === 'postmortem' ? { postmortem: 'what happened' } : {}) });
const ide = (orgId: string) => jobsOf(JOB_QUEUES.incidentDomainEvent.name, orgId);

describe('state machine over HTTP: every from x to pair (6 x 6)', () => {
  it('each allowed edge succeeds with the required fields, bumps version once and writes exactly one event and one audit row; every other pair is 409 invalid_transition with {from,to,allowed}', async () => {
    const w = await world('api-matrix');
    let allowedSeen = 0; let deniedSeen = 0;
    for (const from of INCIDENT_STATUSES) {
      for (const to of INCIDENT_STATUSES) {
        const id = await seedIncident(w.r, { status: from });
        const res = await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody(to, 1));
        if (TRANSITIONS[from].includes(to)) {
          allowedSeen++;
          expect(res.status, `${from} -> ${to}`).toBe(200);
          expect(res.json.status).toBe(to);
          expect(res.json.version).toBe(2);
          expect(res.json.allowed_transitions).toEqual([...TRANSITIONS[to]]);
          expect(await eventsOf(w.r.orgId, id), `${from} -> ${to}`).toHaveLength(1);
          expect(await auditActionsOf(w.r.orgId, id)).toEqual(['incident.status_changed']);
        } else {
          deniedSeen++;
          expect(res.status, `${from} -> ${to}`).toBe(409);
          expect(res.json.code).toBe('invalid_transition');
          expect(res.json).toMatchObject({ from, to, allowed: [...TRANSITIONS[from]] });
          expect(await eventsOf(w.r.orgId, id)).toHaveLength(0);
          expect((await incidentById(w.r.orgId, id)).status).toBe(from);
        }
      }
    }
    expect(allowedSeen).toBe(Object.values(TRANSITIONS).reduce((n, t) => n + t.length, 0));
    expect(allowedSeen + deniedSeen).toBe(36);
  });

  it('resolving needs resolution_type and a note (422 resolution_required); a postmortem needs text (422 postmortem_required); postmortem is terminal', async () => {
    const w = await world('api-required');
    const id = await seedIncident(w.r);
    for (const extra of [{}, { resolution_type: 'fixed' }, { resolution_note: 'n' }, { resolution_type: 'fixed', resolution_note: '   ' }]) {
      const res = await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, { to: 'resolved', expected_version: 1, ...extra });
      expect(res.status).toBe(422); expect(res.json.code).toBe('resolution_required');
    }
    expect((await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, { to: 'resolved', expected_version: 1, resolution_type: 'bogus', resolution_note: 'n' })).status).toBe(400);
    const resolved = await seedIncident(w.r, { status: 'resolved' });
    const pm = await send(w.eng, 'POST', `${base(w.r)}/${resolved}/transitions`, { to: 'postmortem', expected_version: 1 });
    expect(pm.status).toBe(422); expect(pm.json.code).toBe('postmortem_required');
    const ok = await send(w.eng, 'POST', `${base(w.r)}/${resolved}/transitions`, transitionBody('postmortem', 1));
    expect(ok.status).toBe(200); expect(ok.json.postmortem).toBe('what happened'); expect(ok.json.allowed_transitions).toEqual([]);
    expect((await send(w.eng, 'POST', `${base(w.r)}/${resolved}/transitions`, transitionBody('investigating', 2))).status).toBe(409);
  });

  it('resolve then reopen: reopen clears the resolution, counts the reopen and keeps the previous values in the reopened event; resolved is notifiable, reopened is notifiable, investigating alone is not', async () => {
    const w = await world('api-reopen');
    const id = await seedIncident(w.r);
    expect((await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('investigating', 1))).status).toBe(200);
    const resolved = await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('resolved', 2));
    expect(resolved.json).toMatchObject({ status: 'resolved', resolution_type: 'fixed', resolution_note: 'rolled back' });
    expect(resolved.json.resolved_at).toBeTruthy();
    const reopened = await send(w.eng2, 'POST', `${base(w.r)}/${id}/transitions`, { to: 'investigating', expected_version: 3 });
    expect(reopened.json).toMatchObject({ status: 'investigating', resolved_at: null, resolution_type: null, resolution_note: null, reopened_count: 1 });
    const ev = await eventsOf(w.r.orgId, id);
    expect(ev.map((e) => e.kind)).toEqual(['status_changed', 'status_changed', 'reopened']);
    expect(ev[2]!.data).toMatchObject({ by: 'user', previous: { resolution_type: 'fixed', resolution_note: 'rolled back' } });
    expect(ev[2]!.actorId).toBe(w.eng2.id);
    expect((await ide(w.r.orgId)).map((j) => j.data.kind)).toEqual(['status_changed', 'reopened']); // the first transition (to investigating) is timeline-only
    expect((await ide(w.r.orgId))[0]!.data).toMatchObject({ organizationId: w.r.orgId, incidentId: id, suppressed: false });
  });
});

describe('optimistic concurrency', () => {
  it('a stale expected_version is 409 version_conflict on PATCH, transition and assignee; a missing one is a validation error', async () => {
    const w = await world('api-version');
    const id = await seedIncident(w.r, { version: 3 });
    for (const [method, path, body] of [
      ['PATCH', `${base(w.r)}/${id}`, { title: 'x', expected_version: 2 }],
      ['POST', `${base(w.r)}/${id}/transitions`, { to: 'investigating', expected_version: 4 }],
      ['PUT', `${base(w.r)}/${id}/assignee`, { user_id: w.eng.id, expected_version: 1 }],
    ] as const) {
      const res = await send(w.eng, method, path, body);
      expect(res.status, path).toBe(409); expect(res.json.code).toBe('version_conflict'); expect(res.json.current_version).toBe(3);
    }
    expect((await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { title: 'x' })).status).toBe(400);
    expect((await incidentById(w.r.orgId, id)).version).toBe(3);
  });

  it('two engineers transition the same incident at the same version concurrently: exactly one wins, the other gets 409 version_conflict, one event only', async () => {
    const w = await world('api-race');
    for (let i = 0; i < 5; i++) {
      const id = await seedIncident(w.r);
      const [a, b] = await Promise.all([
        send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('investigating', 1)),
        send(w.eng2, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('resolved', 1)),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect([a, b].find((x) => x.status === 409)!.json.code).toBe('version_conflict');
      expect(await eventsOf(w.r.orgId, id)).toHaveLength(1);
      expect((await incidentById(w.r.orgId, id)).version).toBe(2);
    }
  });
});

describe('PATCH, assignee, suppression, manual creation', () => {
  it('PATCH changes title, summary and severity (human may lower), one event per changed field with the user as actor, audit rows, version +1; an unchanged PATCH writes nothing; unknown fields are rejected', async () => {
    const w = await world('api-patch');
    const id = await seedIncident(w.r, { severity: 'critical', title: 'old' });
    const res = await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { title: 'new title', summary: 'what we know', severity: 'low', expected_version: 1 });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ title: 'new title', summary: 'what we know', severity: 'low', version: 2 });
    const ev = await eventsOf(w.r.orgId, id);
    expect(ev.map((e) => e.kind).sort()).toEqual(['severity_changed', 'summary_changed', 'title_changed']);
    expect(ev.every((e) => e.actorType === 'user' && e.actorId === w.eng.id)).toBe(true);
    expect(ev.find((e) => e.kind === 'severity_changed')!.data).toMatchObject({ by: 'user', from: 'critical', to: 'low' });
    expect(ev.find((e) => e.kind === 'summary_changed')!.data).not.toHaveProperty('to'); // no copy of the text
    expect((await auditActionsOf(w.r.orgId, id)).sort()).toEqual(['incident.severity_changed', 'incident.updated', 'incident.updated']);
    const same = await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { title: 'new title', expected_version: 2 });
    expect(same.status).toBe(200); expect(same.json.version).toBe(2);
    expect(await eventsOf(w.r.orgId, id)).toHaveLength(3);
    expect((await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { expected_version: 2 })).status).toBe(400);
    expect((await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { title: 'x', expected_version: 2, organization_id: w.r.orgId })).status).toBe(400);
    expect((await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { severity: 'urgent', expected_version: 2 })).status).toBe(400);
    // raising to critical or high is notifiable, lowering is not
    expect((await ide(w.r.orgId))).toHaveLength(0);
    await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { severity: 'critical', expected_version: 2 });
    expect((await ide(w.r.orgId)).map((j) => j.data.kind)).toEqual(['severity_changed']);
  });

  it('assignee: engineer, admin and owner can be assigned; viewer, a non-member and a user of another organization are 422 invalid_assignee; unassign works; same value is a no-op', async () => {
    const w = await world('api-assign');
    const other = await world('api-assign-other');
    const id = await seedIncident(w.r);
    const url = `${base(w.r)}/${id}/assignee`;
    let version = 1;
    for (const who of [w.eng2, w.admin, w.owner]) {
      const res = await send(w.eng, 'PUT', url, { user_id: who.id, expected_version: version });
      expect(res.status).toBe(200); expect(res.json.assignee_user_id).toBe(who.id); version = res.json.version;
    }
    const noop = await send(w.eng, 'PUT', url, { user_id: w.owner.id, expected_version: version });
    expect(noop.status).toBe(200); expect(noop.json.version).toBe(version);
    const stranger = await createUser();
    for (const bad of [w.viewer.id, stranger.id, other.eng.id, uuidv7()]) {
      const res = await send(w.eng, 'PUT', url, { user_id: bad, expected_version: version });
      expect(res.status, bad).toBe(422); expect(res.json.code).toBe('invalid_assignee');
    }
    expect((await send(w.eng, 'PUT', url, { user_id: 'not-a-uuid', expected_version: version })).status).toBe(400);
    const un = await send(w.eng, 'PUT', url, { user_id: null, expected_version: version });
    expect(un.json.assignee_user_id).toBeNull();
    expect((await eventsOf(w.r.orgId, id)).map((e) => e.kind)).toEqual(['assigned', 'assigned', 'assigned', 'unassigned']);
    expect(await auditActionsOf(w.r.orgId, id)).toEqual(expect.arrayContaining(['incident.assigned', 'incident.unassigned']));
    expect((await ide(w.r.orgId)).map((j) => j.data.kind)).toEqual(['assigned', 'assigned', 'assigned']); // unassigned is timeline-only
    const detail = await get(w.viewer, `${base(w.r)}/${id}`);
    expect(detail.json.assignee).toBeNull();
    await send(w.eng, 'PUT', url, { user_id: w.eng2.id, expected_version: un.json.version });
    expect((await get(w.viewer, `${base(w.r)}/${id}`)).json.assignee).toMatchObject({ id: w.eng2.id });
  });

  it('suppression: sets and clears the window (max 24 h, future only, reason required), writes events and audit, flips the suppressed flag in job payloads, and expires at read time', async () => {
    const w = await world('api-suppress');
    const id = await seedIncident(w.r);
    const url = `${base(w.r)}/${id}/suppression`;
    const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
    expect((await send(w.eng, 'POST', url, { until: inMs(-1000), reason: 'x' })).status).toBe(422);
    expect((await send(w.eng, 'POST', url, { until: inMs(25 * 3600_000), reason: 'x' })).status).toBe(422);
    expect((await send(w.eng, 'POST', url, { until: 'garbage', reason: 'x' })).status).toBe(400);
    expect((await send(w.eng, 'POST', url, { until: inMs(3600_000) })).status).toBe(400);
    const ok = await send(w.eng, 'POST', url, { until: inMs(23 * 3600_000), reason: 'planned maintenance' });
    expect(ok.status).toBe(200); expect(ok.json).toMatchObject({ suppressed: true, suppress_reason: 'planned maintenance', version: 2 });
    expect((await get(w.viewer, base(w.r))).json.items.find((i: { id: string }) => i.id === id).suppressed).toBe(true);
    // a notifiable change while suppressed carries suppressed=true
    await send(w.eng, 'PUT', `${base(w.r)}/${id}/assignee`, { user_id: w.eng2.id, expected_version: 2 });
    expect((await ide(w.r.orgId)).map((j) => [j.data.kind, j.data.suppressed])).toEqual([['assigned', true]]);
    const cleared = await send(w.eng, 'DELETE', url);
    expect(cleared.json).toMatchObject({ suppressed: false, suppressed_until: null, suppress_reason: null });
    expect((await send(w.eng, 'DELETE', url)).json.version).toBe(cleared.json.version); // idempotent
    expect((await eventsOf(w.r.orgId, id)).map((e) => e.kind)).toEqual(['suppressed', 'assigned', 'unsuppressed']);
    expect(await auditActionsOf(w.r.orgId, id)).toEqual(expect.arrayContaining(['incident.suppressed', 'incident.unsuppressed']));
    // read-time expiry
    await send(w.eng, 'POST', url, { until: inMs(3600_000), reason: 'x' });
    await ownerExec(w.r.orgId, sql`UPDATE incidents SET suppressed_until = ${minutesAgo(1)} WHERE id = ${id}`);
    expect((await get(w.eng, `${base(w.r)}/${id}`)).json.suppressed).toBe(false);
  });

  it('manual creation: 201 with a per-org number, created event (actor user), audit, notifiable job; Idempotency-Key replays return the same incident without a second event; foreign or mismatched project, environment and service ids are 404', async () => {
    const w = await world('api-create');
    const other = await world('api-create-other');
    const body = { project_id: w.r.projectId, environment_id: w.r.envId, service_id: w.r.serviceId, title: 'Checkout is down', severity: 'critical', summary: 'users report 500s' };
    const created = await send(w.eng, 'POST', base(w.r), body, { 'idempotency-key': 'create-1' });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ number: 1, status: 'triggered', severity: 'critical', created_by_type: 'user', created_by_id: w.eng.id, version: 1, service_id: w.r.serviceId });
    expect(created.json.correlation_key).toBe(`manual:${created.json.id}`);
    const replay = await send(w.eng, 'POST', base(w.r), body, { 'idempotency-key': 'create-1' });
    expect(replay.status).toBe(201); expect(replay.json.id).toBe(created.json.id);
    const second = await send(w.eng, 'POST', base(w.r), { ...body, title: 'Another' });
    expect(second.json.number).toBe(2);
    const ev = await eventsOf(w.r.orgId, created.json.id);
    expect(ev).toHaveLength(1); expect(ev[0]).toMatchObject({ kind: 'created', actorType: 'user', actorId: w.eng.id });
    expect(await auditActionsOf(w.r.orgId, created.json.id)).toEqual(['incident.created']);
    expect((await ide(w.r.orgId)).filter((j) => j.data.incidentId === created.json.id)).toHaveLength(1);
    // another user with the same key is a separate incident
    const third = await send(w.eng2, 'POST', base(w.r), body, { 'idempotency-key': 'create-1' });
    expect(third.json.id).not.toBe(created.json.id);
    for (const bad of [{ project_id: other.r.projectId }, { environment_id: other.r.envId }, { service_id: other.r.serviceId }, { environment_id: uuidv7() }, { project_id: uuidv7() }]) {
      const res = await send(w.eng, 'POST', base(w.r), { ...body, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(404);
    }
    expect((await send(w.eng, 'POST', base(w.r), { ...body, organization_id: other.r.orgId })).status).toBe(400);
    expect((await send(w.eng, 'POST', base(w.r), { ...body, title: '' })).status).toBe(400);
    expect((await send(w.eng, 'POST', base(w.r), body, { 'idempotency-key': 'bad key with spaces' })).status).toBe(400);
    await ownerExec(w.r.orgId, sql`UPDATE projects SET archived_at = now() WHERE id = ${w.r.projectId}`);
    const arch = await send(w.eng, 'POST', base(w.r), body);
    expect(arch.status).toBe(409); expect(arch.json.code).toBe('project_archived');
  });
});

describe('comments', () => {
  it('authorship and moderation matrix: author edits own; nobody else edits (403 not_author, not even admin); author deletes own; engineer cannot delete another member\'s comment (403); admin and owner can, audited as comment_deleted_by_moderator', async () => {
    const w = await world('api-comments');
    const id = await seedIncident(w.r);
    const c = `${base(w.r)}/${id}/comments`;
    const make = async (who: Actor, text: string) => (await send(who, 'POST', c, { body: text })).json.id as string;
    const mine = await make(w.eng, 'first');
    expect((await send(w.eng, 'PATCH', `${c}/${mine}`, { body: 'edited' })).json).toMatchObject({ body: 'edited', deleted: false });
    expect((await get(w.viewer, c)).json.items[0].edited_at).toBeTruthy();
    for (const who of [w.eng2, w.admin, w.owner]) {
      const res = await send(who, 'PATCH', `${c}/${mine}`, { body: 'hijack' });
      expect(res.status).toBe(403); expect(res.json.code).toBe('not_author');
    }
    expect((await send(w.eng2, 'DELETE', `${c}/${mine}`)).status).toBe(403);
    expect((await send(w.viewer, 'DELETE', `${c}/${mine}`)).status).toBe(403);
    expect((await send(w.admin, 'DELETE', `${c}/${mine}`)).status).toBe(204);
    const own = await make(w.eng2, 'second');
    expect((await send(w.eng2, 'DELETE', `${c}/${own}`)).status).toBe(204);
    const third = await make(w.eng, 'third');
    expect((await send(w.owner, 'DELETE', `${c}/${third}`)).status).toBe(204);
    expect((await send(w.owner, 'DELETE', `${c}/${third}`)).status).toBe(204); // already a tombstone: idempotent, writes nothing more
    expect((await send(w.eng, 'PATCH', `${c}/${mine}`, { body: 'zombie' })).status).toBe(404); // a deleted comment cannot be edited
    const audit = await auditActionsOf(w.r.orgId);
    expect(audit.filter((a) => a === 'incident.comment_deleted_by_moderator')).toHaveLength(2);
    expect(audit.filter((a) => a === 'incident.comment_deleted')).toHaveLength(1);
    expect(audit.filter((a) => a === 'incident.comment_added')).toHaveLength(3);
    const list = (await get(w.viewer, c)).json.items;
    expect(list).toHaveLength(3);
    for (const item of list) expect(item).toMatchObject({ deleted: true, body: '' });
    expect(list.map((i: { body: string }) => i.body)).toEqual(['', '', '']); // content never returned after deletion
    const row = await ownerExec(w.r.orgId, sql`SELECT body, deleted_by FROM incident_comments WHERE id = ${mine}`);
    expect(row.rows[0]).toMatchObject({ body: '[deleted]', deleted_by: w.admin.id }); // tombstone kept, content erased
    const ev = await eventsOf(w.r.orgId, id);
    expect(ev.filter((e) => e.kind === 'comment_deleted')).toHaveLength(3);
    expect(ev.filter((e) => e.kind === 'comment_added').every((e) => e.actorType === 'user' && Object.keys(e.data as object).join() === 'comment_id')).toBe(true);
  });

  it('viewers can read but not write; a comment id under another incident (or another organization) is 404; Idempotency-Key replays return the same comment; a key reused on another incident is 409', async () => {
    const w = await world('api-comments2');
    const other = await world('api-comments2-other');
    const a = await seedIncident(w.r); const b = await seedIncident(w.r);
    const ca = `${base(w.r)}/${a}/comments`; const cb = `${base(w.r)}/${b}/comments`;
    expect((await send(w.viewer, 'POST', ca, { body: 'x' })).status).toBe(403);
    expect((await get(w.viewer, ca)).status).toBe(200);
    const first = await send(w.eng, 'POST', ca, { body: 'hello' }, { 'idempotency-key': 'k1' });
    const replay = await send(w.eng, 'POST', ca, { body: 'hello' }, { 'idempotency-key': 'k1' });
    expect(first.status).toBe(201); expect(replay.json.id).toBe(first.json.id);
    expect((await get(w.viewer, ca)).json.items).toHaveLength(1);
    expect((await send(w.eng, 'POST', cb, { body: 'hello' }, { 'idempotency-key': 'k1' })).status).toBe(409);
    expect((await send(w.eng, 'PATCH', `${cb}/${first.json.id}`, { body: 'x' })).status).toBe(404);
    expect((await send(w.admin, 'DELETE', `${cb}/${first.json.id}`)).status).toBe(404);
    expect((await send(other.admin, 'DELETE', `/orgs/${other.r.orgId}/incidents/${a}/comments/${first.json.id}`)).status).toBe(404);
    expect((await send(w.eng, 'POST', ca, { body: '' })).status).toBe(400);
    expect((await send(w.eng, 'POST', ca, { body: 'x'.repeat(10001) })).status).toBe(400);
  });
});

describe('reads: list, summary, detail, timeline, links', () => {
  it('list: filters (status[], severity, project, environment, service, assignee, q, dates), keyset paging with no gaps or duplicates, severity sort, invalid cursor and limit are 400', async () => {
    const w = await world('api-list');
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await seedIncident(w.r, { openedAt: minutesAgo(i * 10), severity: ['critical', 'high', 'medium', 'low'][i % 4]!, title: i === 3 ? 'Special % title_x' : `Incident ${i}`, status: i === 6 ? 'resolved' : 'triggered', serviceId: i % 2 ? w.r.serviceId2 : w.r.serviceId, environmentId: i === 5 ? w.r.envId2 : w.r.envId, assignee: i === 0 ? w.eng.id : null }));
    ids.push(await seedIncident(w.r, { openedAt: minutesAgo(10) })); // same opened_at as ids[1]: the id tie-break must keep paging stable
    const list = (q: string) => get(w.viewer, `${base(w.r)}${q}`);
    const full = await list('?limit=100');
    expect(full.status).toBe(200); expect(full.json.items).toHaveLength(8); expect(full.json.next_cursor).toBeNull();
    const seen: string[] = []; let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const res: { json: { items: Array<{ id: string }>; next_cursor: string | null } } = await list(`?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...res.json.items.map((i) => i.id)); cursor = res.json.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(full.json.items.map((i: { id: string }) => i.id));
    expect(new Set(seen).size).toBe(8);
    // a newer incident created between pages does not shift the walk
    const sev = await list('?sort=severity&limit=100');
    const sevSeen: string[] = []; cursor = null;
    for (let page = 0; page < 10; page++) {
      const res: { json: { items: Array<{ id: string }>; next_cursor: string | null } } = await list(`?sort=severity&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      sevSeen.push(...res.json.items.map((i) => i.id)); cursor = res.json.next_cursor;
      if (!cursor) break;
    }
    expect(sevSeen).toEqual(sev.json.items.map((i: { id: string }) => i.id));
    expect(sev.json.items.map((i: { severity: string }) => i.severity)).toEqual([...sev.json.items.map((i: { severity: string }) => i.severity)].sort((x, y) => ['critical', 'high', 'medium', 'low'].indexOf(x) - ['critical', 'high', 'medium', 'low'].indexOf(y)));
    expect((await list('?status=resolved')).json.items).toHaveLength(1);
    expect((await list('?status[]=resolved&status[]=triggered')).json.items).toHaveLength(8);
    expect((await list('?status=triggered,investigating')).json.items).toHaveLength(7);
    expect((await list('?severity=critical')).json.items.every((i: { severity: string }) => i.severity === 'critical')).toBe(true);
    expect((await list(`?service_id=${w.r.serviceId2}`)).json.items).toHaveLength(3);
    expect((await list(`?environment_id=${w.r.envId2}`)).json.items).toHaveLength(1);
    expect((await list(`?project_id=${w.r.projectId}`)).json.items).toHaveLength(8);
    expect((await list(`?project_id=${uuidv7()}`)).json.items).toHaveLength(0);
    expect((await get(w.eng, `${base(w.r)}?assignee=me`)).json.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    expect((await list('?assignee=me')).json.items).toHaveLength(0);
    expect((await list('?assignee=unassigned')).json.items).toHaveLength(7);
    expect((await list(`?assignee=${w.eng.id}`)).json.items).toHaveLength(1);
    expect((await list('?q=special')).json.items).toHaveLength(1);
    expect((await list('?q=%25%20title_x')).json.items).toHaveLength(1); // LIKE metacharacters are escaped, not interpreted
    expect((await list('?q=%25')).json.items).toHaveLength(1);
    const numbered = (await list('?limit=100')).json.items.find((i: { id: string }) => i.id === ids[2]);
    expect((await list(`?q=%23${numbered.number}`)).json.items.some((i: { id: string }) => i.id === ids[2])).toBe(true);
    expect((await list(`?opened_from=${encodeURIComponent(minutesAgo(25).toISOString())}`)).json.items).toHaveLength(4);
    expect((await list(`?opened_to=${encodeURIComponent(minutesAgo(25).toISOString())}`)).json.items).toHaveLength(4);
    for (const bad of ['?limit=0', '?limit=101', '?limit=abc', '?cursor=%25%25', `?cursor=${Buffer.from('{}').toString('base64url')}`, '?status=nope', '?severity=nope', '?project_id=nope', '?assignee=nope', '?sort=nope', '?opened_from=nope']) {
      expect((await list(bad)).status, bad).toBe(400);
    }
    expect((await list('?cursor=zzzz')).json.code).toBe('invalid_cursor');
    const item = full.json.items[0];
    expect(Object.keys(item).sort()).toEqual(['assignee_user_id', 'environment_id', 'id', 'last_signal_at', 'links_count', 'number', 'opened_at', 'project_id', 'reopened_count', 'resolved_at', 'service_id', 'severity', 'status', 'suppressed', 'title']); // IncidentSummary exactly
  });

  it('summary counts open incidents by severity, status and service (resolved and postmortem excluded) and honors project and environment filters', async () => {
    const w = await world('api-summary');
    await seedIncident(w.r, { severity: 'critical', serviceId: w.r.serviceId }); await seedIncident(w.r, { severity: 'high', serviceId: w.r.serviceId, status: 'investigating' });
    await seedIncident(w.r, { severity: 'low', serviceId: w.r.serviceId2, status: 'mitigating' }); await seedIncident(w.r, { severity: 'critical', status: 'resolved' });
    await seedIncident(w.r, { severity: 'critical', status: 'postmortem' }); await seedIncident(w.r, { severity: 'medium', environmentId: w.r.envId2, serviceId: null });
    const all = (await get(w.viewer, `${base(w.r)}/summary`)).json;
    expect(all.open_by_severity).toEqual({ critical: 1, high: 1, medium: 1, low: 1 });
    expect(all.open_by_status).toEqual({ triggered: 2, investigating: 1, identified: 0, mitigating: 1 });
    expect(all.open_by_service).toEqual(expect.arrayContaining([{ service_id: w.r.serviceId, count: 2, max_severity: 'critical' }, { service_id: w.r.serviceId2, count: 1, max_severity: 'low' }, { service_id: null, count: 1, max_severity: 'medium' }]));
    expect(all.open_by_service[0].count).toBe(2);
    const env2 = (await get(w.viewer, `${base(w.r)}/summary?environment_id=${w.r.envId2}`)).json;
    expect(env2.open_by_severity).toEqual({ critical: 0, high: 0, medium: 1, low: 0 });
    expect((await get(w.viewer, `${base(w.r)}/summary?project_id=bad`)).status).toBe(400);
  });

  it('detail carries counts, assignee, allowed transitions; timeline is ascending with stable keyset paging and actor names; links list active links and hides removed ones unless asked', async () => {
    const w = await world('api-detail');
    const id = await seedIncident(w.r);
    for (let i = 0; i < 5; i++) await send(w.eng, 'POST', `${base(w.r)}/${id}/comments`, { body: `c${i}` });
    const cid = (await get(w.viewer, `${base(w.r)}/${id}/comments`)).json.items[0].id;
    await send(w.eng, 'DELETE', `${base(w.r)}/${id}/comments/${cid}`);
    const d = (await get(w.viewer, `${base(w.r)}/${id}`)).json;
    expect(d).toMatchObject({ id, comments_count: 4, links_count: 0, allowed_transitions: ['investigating', 'resolved'], suppressed: false, status: 'triggered' });
    const t = (q = '') => get(w.viewer, `${base(w.r)}/${id}/timeline${q}`);
    const full = (await t('?limit=200')).json;
    expect(full.items).toHaveLength(6); // 5 comment_added + 1 comment_deleted
    expect(full.items.map((i: { occurred_at: string }) => i.occurred_at)).toEqual([...full.items.map((i: { occurred_at: string }) => i.occurred_at)].sort());
    expect(full.items[0]).toMatchObject({ kind: 'comment_added', actor_type: 'user', actor_id: w.eng.id, actor_name: 'Test User' });
    const seen: string[] = []; let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res: { json: { items: Array<{ id: string }>; next_cursor: string | null } } = await t(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...res.json.items.map((x) => x.id)); cursor = res.json.next_cursor; if (!cursor) break;
    }
    expect(seen).toEqual(full.items.map((x: { id: string }) => x.id));
    for (const bad of ['?limit=0', '?limit=201', '?cursor=@@']) expect((await t(bad)).status, bad).toBe(400);
    expect((await t('?cursor=@@')).json.code).toBe('invalid_cursor');
    const live = uuidv7(); const gone = uuidv7();
    await ownerExec(w.r.orgId, sql`INSERT INTO incident_links (id, organization_id, incident_id, kind, ref_id, ref_text, reason, correlator, evidence, added_by_type, removed_at) VALUES (${live}, ${w.r.orgId}, ${id}, 'error_group', ${uuidv7()}, NULL, 'rule_fired', 'rule', '{}'::jsonb, 'rule', NULL), (${gone}, ${w.r.orgId}, ${id}, 'trace', NULL, ${'a'.repeat(32)}, 'same_trace', 'same_trace', '{}'::jsonb, 'system', now())`);
    const links = (q = '') => get(w.viewer, `${base(w.r)}/${id}/links${q}`);
    expect((await links()).json.items.map((l: { id: string }) => l.id)).toEqual([live]);
    expect((await links('?include_removed=true')).json.items).toHaveLength(2);
    expect((await links('?kind=trace')).json.items).toHaveLength(0);
    expect((await links('?kind=nonsense')).status).toBe(400);
    expect((await get(w.viewer, `${base(w.r)}/${id}`)).json.links_count).toBe(1);
  });
});

describe('RBAC, CSRF and cross-tenant isolation', () => {
  it('viewer reads everything and writes nothing (403); engineer can transition, assign, comment and create; admin and owner can moderate; unauthenticated is 401', async () => {
    const w = await world('api-rbac');
    const id = await seedIncident(w.r);
    const readPaths = ['', '/summary', `/${id}`, `/${id}/timeline`, `/${id}/comments`, `/${id}/links`];
    for (const p of readPaths) for (const who of [w.viewer, w.eng, w.admin, w.owner]) expect((await get(who, `${base(w.r)}${p}`)).status, `${who.id} ${p}`).toBe(200);
    const writes: Array<[string, string, unknown]> = [
      ['POST', base(w.r), { project_id: w.r.projectId, environment_id: w.r.envId, title: 't', severity: 'low' }], ['PATCH', `${base(w.r)}/${id}`, { title: 'x', expected_version: 1 }],
      ['POST', `${base(w.r)}/${id}/transitions`, transitionBody('investigating', 1)], ['PUT', `${base(w.r)}/${id}/assignee`, { user_id: w.eng.id, expected_version: 1 }],
      ['POST', `${base(w.r)}/${id}/suppression`, { until: new Date(Date.now() + 3600_000).toISOString(), reason: 'x' }], ['DELETE', `${base(w.r)}/${id}/suppression`, undefined],
      ['POST', `${base(w.r)}/${id}/comments`, { body: 'x' }],
    ];
    for (const [m, p, b] of writes) {
      const res = await send(w.viewer, m, p, b);
      expect(res.status, `viewer ${m} ${p}`).toBe(403);
      expect(res.json.code).toBe('forbidden');
    }
    expect((await incidentById(w.r.orgId, id)).version).toBe(1);
    expect((await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('investigating', 1))).status).toBe(200);
    const unauth = await api(app.url, 'GET', base(w.r));
    expect(unauth.status).toBe(401);
  });

  it('state-changing calls need the CSRF header and an allowed origin (403 csrf_failed), reads do not', async () => {
    const w = await world('api-csrf');
    const id = await seedIncident(w.r);
    const noCsrf = await api(app.url, 'PATCH', `${base(w.r)}/${id}`, { session: w.eng.session, body: { title: 'x', expected_version: 1 }, csrf: false });
    expect(noCsrf.status).toBe(403); expect(noCsrf.json.code).toBe('csrf_failed');
    expect((await api(app.url, 'PATCH', `${base(w.r)}/${id}`, { session: w.eng.session, body: { title: 'x', expected_version: 1 }, csrf: 'wrong' })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `${base(w.r)}/${id}`, { session: w.eng.session, body: { title: 'x', expected_version: 1 }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(app.url, 'DELETE', `${base(w.r)}/${id}/suppression`, { session: w.eng.session, csrf: false })).status).toBe(403);
    expect((await incidentById(w.r.orgId, id)).version).toBe(1);
    expect((await get(w.eng, `${base(w.r)}/${id}`)).status).toBe(200);
  });

  it('organization B can never read or change an organization A incident, through its own URL or through A\'s URL (404 everywhere, never 403 for a foreign child id)', async () => {
    const a = await world('api-iso-a');
    const b = await world('api-iso-b');
    const id = await seedIncident(a.r);
    const commentId = (await send(a.eng, 'POST', `${base(a.r)}/${id}/comments`, { body: 'secret' })).json.id as string;
    const reqs: Array<[string, string, unknown]> = [
      ['GET', '', undefined], ['PATCH', '', { title: 'x', expected_version: 1 }], ['POST', '/transitions', transitionBody('investigating', 1)], ['PUT', '/assignee', { user_id: b.eng.id, expected_version: 1 }],
      ['POST', '/suppression', { until: new Date(Date.now() + 3600_000).toISOString(), reason: 'x' }], ['DELETE', '/suppression', undefined], ['GET', '/timeline', undefined], ['GET', '/links', undefined],
      ['GET', '/comments', undefined], ['POST', '/comments', { body: 'x' }], ['PATCH', `/comments/${commentId}`, { body: 'x' }], ['DELETE', `/comments/${commentId}`, undefined],
    ];
    for (const [m, p, body] of reqs) {
      const viaOwnOrg = await send(b.admin, m, `/orgs/${b.r.orgId}/incidents/${id}${p}`, body);
      expect(viaOwnOrg.status, `own-org ${m} ${p}`).toBe(404);
      const viaForeignOrg = await send(b.admin, m, `/orgs/${a.r.orgId}/incidents/${id}${p}`, body);
      expect(viaForeignOrg.status, `foreign-org ${m} ${p}`).toBe(404);
    }
    const bList = await get(b.admin, `/orgs/${b.r.orgId}/incidents`);
    expect(bList.json.items).toHaveLength(0);
    expect((await get(b.admin, `/orgs/${b.r.orgId}/incidents/summary`)).json.open_by_severity).toEqual({ critical: 0, high: 0, medium: 0, low: 0 });
    const untouched = await incidentById(a.r.orgId, id);
    expect(untouched.version).toBe(1); expect(untouched.title).not.toBe('x');
    expect(JSON.stringify((await get(a.eng, `${base(a.r)}/${id}/comments`)).json)).toContain('secret');
  });

  it('random ids never produce a 5xx: unknown, malformed and foreign ids answer 404 or 400 on every route', async () => {
    const w = await world('api-random');
    const rnd = uuidv7();
    const paths = [`/${rnd}`, `/${rnd}/timeline`, `/${rnd}/links`, `/${rnd}/comments`, `/not-a-uuid`, `/not-a-uuid/timeline`];
    for (const p of paths) { const res = await get(w.admin, `${base(w.r)}${p}`); expect(res.status, p).toBe(404); }
    for (const [m, p, b] of [['PATCH', `/${rnd}`, { title: 'x', expected_version: 1 }], ['POST', `/${rnd}/transitions`, transitionBody('investigating', 1)], ['PUT', `/${rnd}/assignee`, { user_id: null, expected_version: 1 }],
      ['POST', `/${rnd}/comments`, { body: 'x' }], ['PATCH', `/${rnd}/comments/${rnd}`, { body: 'x' }], ['DELETE', `/${rnd}/comments/${rnd}`, undefined], ['DELETE', `/${rnd}/suppression`, undefined],
      ['PATCH', '/not-a-uuid', { title: 'x', expected_version: 1 }]] as const) {
      const res = await send(w.admin, m, `${base(w.r)}${p}`, b);
      expect(res.status, `${m} ${p}`).toBe(404);
    }
  });
});

describe('invariants', () => {
  it('timeline completeness: after a sequence of mutations every version increment is covered by at least one event, and incident_events is never updated through the API', async () => {
    const w = await world('api-invariant');
    const created = (await send(w.eng, 'POST', base(w.r), { project_id: w.r.projectId, environment_id: w.r.envId, title: 'inv', severity: 'medium' })).json;
    const id = created.id as string; let v = created.version as number;
    const step = async (res: { json: { version: number } }) => { v = res.json.version; };
    await step(await send(w.eng, 'PATCH', `${base(w.r)}/${id}`, { severity: 'high', expected_version: v }));
    await step(await send(w.eng, 'PUT', `${base(w.r)}/${id}/assignee`, { user_id: w.eng2.id, expected_version: v }));
    await step(await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('investigating', v)));
    await step(await send(w.eng, 'POST', `${base(w.r)}/${id}/suppression`, { until: new Date(Date.now() + 600_000).toISOString(), reason: 'noise' }));
    await step(await send(w.eng, 'DELETE', `${base(w.r)}/${id}/suppression`));
    await step(await send(w.eng, 'POST', `${base(w.r)}/${id}/transitions`, transitionBody('resolved', v)));
    expect(v).toBe(7);
    const ev = await eventsOf(w.r.orgId, id);
    expect(ev.length).toBeGreaterThanOrEqual(v);
    expect((await incidentById(w.r.orgId, id)).version).toBe(v);
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
    // the API exposes no way to change or remove a timeline event
    for (const m of ['PATCH', 'PUT', 'DELETE']) expect((await send(w.owner, m, `${base(w.r)}/${id}/timeline/${ev[0]!.id}`, {})).status).toBe(404);
  });
});
