// Task 3.7: PATCH /api/v1/orgs/:orgId/errors/:id (error group status). Real HTTP + PostgreSQL. The generated route x role matrix covers the
// permission table; these tests cover transitions, validation, audit, rollback, tenant isolation and CSRF.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, makeDb, requireEnv } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { api, bootApp, pools, tenant, type Booted, type TestSession } from './helpers.js';
import { actorIn, auditRows, ownerQuery } from './catalog-util.js';
import { groupRow, ingestAndProcess, mk, telemetryWith, type Tenant } from './fast-path-util.js';
import { ErrorStatusService } from '../src/modules/errors/errors-status.service.js';

let app: Booted;
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 2 });
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

async function seedGroup(t: Tenant): Promise<string> {
  await (await ingestAndProcess(app, t, [mk('A', 'fa')], telemetryWith())).run();
  return (await groupRow(t.organizationId))[0].id as string;
}
const patch = (t: Tenant, id: string, body: unknown, session: TestSession, extra: object = {}) =>
  api(app.url, 'PATCH', `/orgs/${t.organizationId}/errors/${id}`, { session, body, ...extra });

describe('PATCH /errors/:id status transitions', () => {
  it('every allowed transition updates the lifecycle columns, returns the group and writes one audit row each', async () => {
    const t = await tenant('st-trans');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);

    let r = await patch(t, id, { status: 'resolved', resolved_in_release: 'v2.0.1' }, eng.session);
    expect(r.status).toBe(200);
    expect(r.json.group).toMatchObject({ id, status: 'resolved', resolvedInRelease: 'v2.0.1', regressed: false, service: 'payment-api', environment: 'production' });
    expect(r.json.group.resolvedAt).toEqual(expect.any(String));
    expect(await groupRow(t.organizationId, id)).toMatchObject({ status: 'resolved', resolved_by: eng.id, resolved_in_release: 'v2.0.1' });

    r = await patch(t, id, { status: 'unresolved' }, eng.session);
    expect(r.status).toBe(200);
    expect(await groupRow(t.organizationId, id)).toMatchObject({ status: 'unresolved', resolved_at: null, resolved_by: null, resolved_in_release: null });

    const until = new Date(Date.now() + 86_400_000).toISOString();
    r = await patch(t, id, { status: 'ignored', ignored_until: until }, eng.session);
    expect(r.status).toBe(200);
    expect(r.json.group).toMatchObject({ status: 'ignored', ignoredUntil: until });

    r = await patch(t, id, { status: 'unresolved' }, eng.session);
    expect(r.json.group).toMatchObject({ status: 'unresolved', ignoredUntil: null });
    r = await patch(t, id, { status: 'resolved' }, eng.session);
    expect(r.status).toBe(200);
    r = await patch(t, id, { status: 'ignored' }, eng.session); // resolved -> ignored is allowed
    expect(r.json.group).toMatchObject({ status: 'ignored', resolvedAt: null });

    const audits = await auditRows(t.organizationId, 'error_group.status_changed');
    expect(audits).toHaveLength(6);
    expect(audits.every((a) => a.actor_id === eng.id && a.target_type === 'error_group' && a.target_id === id)).toBe(true);
    expect(audits[0]!.data).toEqual({ from: 'unresolved', to: 'resolved', resolved_in_release: 'v2.0.1' });
    expect(audits[1]!.data).toEqual({ from: 'resolved', to: 'unresolved' });
  });

  it('ignored -> resolved is 409 invalid_group_transition (and changes nothing); ignored -> unresolved -> resolved works', async () => {
    const t = await tenant('st-409');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);
    await patch(t, id, { status: 'ignored' }, eng.session);
    const r = await patch(t, id, { status: 'resolved' }, eng.session);
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('invalid_group_transition');
    expect((await groupRow(t.organizationId, id)).status).toBe('ignored');
    expect(await auditRows(t.organizationId, 'error_group.status_changed')).toHaveLength(1);
    await patch(t, id, { status: 'unresolved' }, eng.session);
    expect((await patch(t, id, { status: 'resolved' }, eng.session)).status).toBe(200);
  });

  it('a manual unresolve clears the regressed flag', async () => {
    const t = await tenant('st-regflag');
    const eng = await actorIn(t.organizationId, 'admin');
    const id = await seedGroup(t);
    await ownerQuery(t.organizationId, `UPDATE error_groups SET regressed = true, regressed_at = now() WHERE id = $1`, [id]);
    const r = await patch(t, id, { status: 'unresolved' }, eng.session);
    expect(r.json.group.regressed).toBe(false);
    expect((await groupRow(t.organizationId, id)).regressed).toBe(false);
  });

  it('strict body validation: unknown fields, bad status, misplaced or invalid options, empty body, bad json are 400/415 and change nothing', async () => {
    const t = await tenant('st-valid');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);
    const past = new Date(Date.now() - 1000).toISOString();
    const bad: unknown[] = [{}, { status: 'open' }, { status: 'resolved', organization_id: t.organizationId }, { status: 'resolved', resolved_in_release: '' },
      { status: 'resolved', resolved_in_release: 'x'.repeat(201) }, { status: 'unresolved', resolved_in_release: 'v1' }, { status: 'resolved', ignored_until: new Date(Date.now() + 5000).toISOString() },
      { status: 'ignored', ignored_until: 'tomorrow' }, { status: 'ignored', ignored_until: past }, { status: ['resolved'] }, 'resolved', null];
    for (const body of bad) {
      const r = await patch(t, id, body, eng.session);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.code).toBe('validation_failed');
    }
    const raw = await fetch(`${app.url}/api/v1/orgs/${t.organizationId}/errors/${id}`, { method: 'PATCH', headers: { cookie: eng.session.cookie, 'x-nexus-csrf': eng.session.csrf, 'content-type': 'application/json' }, body: '{not json' });
    expect(raw.status).toBe(400);
    expect((await groupRow(t.organizationId, id)).status).toBe('unresolved');
    expect(await auditRows(t.organizationId, 'error_group.status_changed')).toHaveLength(0);
  });

  it('a non-UUID or unknown id is 404, never 5xx', async () => {
    const t = await tenant('st-404');
    const eng = await actorIn(t.organizationId, 'engineer');
    for (const id of ['nope', uuidv7(), '00000000-0000-0000-0000-000000000000']) expect((await patch(t, id, { status: 'resolved' }, eng.session)).status).toBe(404);
  });
});

describe('PATCH /errors/:id security', () => {
  it('viewer is 403, engineer/admin/owner allowed; anonymous is 401', async () => {
    const t = await tenant('st-roles');
    const id = await seedGroup(t);
    expect((await patch(t, id, { status: 'resolved' }, (await actorIn(t.organizationId, 'viewer')).session)).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${t.organizationId}/errors/${id}`, { body: { status: 'resolved' } })).status).toBe(401);
    for (const role of ['engineer', 'admin', 'owner'] as const) {
      const a = await actorIn(t.organizationId, role);
      expect((await patch(t, id, { status: 'ignored' }, a.session)).status).toBe(200);
      await patch(t, id, { status: 'unresolved' }, a.session);
    }
  });

  it('cross-tenant group id is 404 for a member of another organization, and the foreign group is untouched', async () => {
    const a = await tenant('st-a'); const b = await tenant('st-b');
    const idA = await seedGroup(a);
    const ownerB = await actorIn(b.organizationId, 'owner');
    const r = await patch(b, idA, { status: 'resolved' }, ownerB.session);
    expect(r.status).toBe(404);
    expect((await groupRow(a.organizationId, idA)).status).toBe('unresolved');
    expect(await auditRows(a.organizationId, 'error_group.status_changed')).toHaveLength(0);
    // a member of A cannot reach the group through B's URL either
    const engA = await actorIn(a.organizationId, 'engineer');
    expect((await patch(b, idA, { status: 'resolved' }, engA.session)).status).toBe(404);
  });

  it('CSRF: missing or wrong token is 403 csrf_failed and nothing changes', async () => {
    const t = await tenant('st-csrf');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);
    expect((await patch(t, id, { status: 'resolved' }, eng.session, { csrf: false })).json.code).toBe('csrf_failed');
    expect((await patch(t, id, { status: 'resolved' }, eng.session, { csrf: 'wrong' })).status).toBe(403);
    expect((await patch(t, id, { status: 'resolved' }, eng.session, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await groupRow(t.organizationId, id)).status).toBe('unresolved');
  });

  it('the body cannot select the tenant or the actor (organization_id / resolved_by are rejected as unknown fields)', async () => {
    const t = await tenant('st-spoof');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);
    expect((await patch(t, id, { status: 'resolved', resolved_by: uuidv7() }, eng.session)).status).toBe(400);
  });
});

describe('atomicity', () => {
  it('a failure after the UPDATE (audit insert rejected) rolls the status change back', async () => {
    const t = await tenant('st-rollback');
    const eng = await actorIn(t.organizationId, 'engineer');
    const id = await seedGroup(t);
    const svc = new ErrorStatusService(makeDb(appPool));
    await expect(svc.change({ userId: eng.id, organizationId: t.organizationId, audit: { ip: 'not-an-ip-address' } }, id, { status: 'resolved' })).rejects.toThrow();
    expect(await groupRow(t.organizationId, id)).toMatchObject({ status: 'unresolved', resolved_at: null, resolved_by: null });
    expect(await auditRows(t.organizationId, 'error_group.status_changed')).toHaveLength(0);
    // and the same call with a valid audit context succeeds
    await svc.change({ userId: eng.id, organizationId: t.organizationId, audit: {} }, id, { status: 'resolved' });
    expect((await groupRow(t.organizationId, id)).status).toBe('resolved');
  });
});
