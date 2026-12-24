// Last-owner protection (including concurrency) and atomic ownership transfer. Real HTTP + PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { api, bootApp, createUser, createSession, pools, type Booted } from './helpers.js';
import { actorIn, auditActions, newOrg, owners, roleOf } from './tenancy-support.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const orgWithOwners = async (n: number) => {
  const orgId = await newOrg();
  const os = await Promise.all(Array.from({ length: n }, () => actorIn(orgId, 'owner')));
  return { orgId, os };
};

describe('last-owner protection', () => {
  it('the only owner cannot demote self, remove self, or leave (409), and nothing is audited', async () => {
    const { orgId, os: [o] } = await orgWithOwners(1);
    const s = o!.session;
    const demote = await api(app.url, 'PATCH', `/orgs/${orgId}/members/${o!.id}`, { session: s, body: { role: 'admin' } });
    expect([demote.status, demote.json.code]).toEqual([409, 'last_owner']);
    expect((await api(app.url, 'DELETE', `/orgs/${orgId}/members/${o!.id}`, { session: s })).status).toBe(409);
    expect((await api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: s })).json.code).toBe('last_owner');
    expect(await owners(orgId)).toEqual([o!.id]);
    expect(await auditActions(orgId)).toEqual([]);
  });

  it('with two owners one may step down, then the remaining one is protected', async () => {
    const { orgId, os: [a, b] } = await orgWithOwners(2);
    expect((await api(app.url, 'PATCH', `/orgs/${orgId}/members/${b!.id}`, { session: a!.session, body: { role: 'viewer' } })).status).toBe(200);
    expect(await owners(orgId)).toEqual([a!.id]);
    expect((await api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: a!.session })).status).toBe(409);
  });

  it('CONCURRENCY: two owners demote each other simultaneously -> exactly one succeeds, one owner remains', async () => {
    for (let i = 0; i < 6; i++) {
      const { orgId, os: [a, b] } = await orgWithOwners(2);
      const out = await Promise.all([
        api(app.url, 'PATCH', `/orgs/${orgId}/members/${b!.id}`, { session: a!.session, body: { role: 'viewer' } }),
        api(app.url, 'PATCH', `/orgs/${orgId}/members/${a!.id}`, { session: b!.session, body: { role: 'viewer' } }),
      ]);
      expect(out.filter((o) => o.status === 200)).toHaveLength(1);
      expect(out.filter((o) => o.status !== 200).every((o) => o.status === 403 || o.status === 409)).toBe(true);
      expect(await owners(orgId)).toHaveLength(1);
      expect(await auditActions(orgId)).toEqual(['member.role_changed']);
    }
  });

  it('CONCURRENCY: two owners remove each other simultaneously -> exactly one succeeds', async () => {
    for (let i = 0; i < 6; i++) {
      const { orgId, os: [a, b] } = await orgWithOwners(2);
      const out = await Promise.all([
        api(app.url, 'DELETE', `/orgs/${orgId}/members/${b!.id}`, { session: a!.session }),
        api(app.url, 'DELETE', `/orgs/${orgId}/members/${a!.id}`, { session: b!.session }),
      ]);
      expect(out.filter((o) => o.status === 204)).toHaveLength(1);
      expect(out.filter((o) => o.status !== 204).every((o) => o.status === 404 || o.status === 409 || o.status === 403)).toBe(true);
      expect(await owners(orgId)).toHaveLength(1);
    }
  });

  it('CONCURRENCY: both owners leave simultaneously -> exactly one leaves (the other gets 409)', async () => {
    for (let i = 0; i < 6; i++) {
      const { orgId, os: [a, b] } = await orgWithOwners(2);
      const out = await Promise.all([api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: a!.session }), api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: b!.session })]);
      expect(out.map((o) => o.status).sort()).toEqual([204, 409]);
      expect(await owners(orgId)).toHaveLength(1);
    }
  });

  it('CONCURRENCY: mixed demote / remove / leave among three owners never leaves zero owners', async () => {
    for (let i = 0; i < 4; i++) {
      const { orgId, os: [a, b, c] } = await orgWithOwners(3);
      await Promise.all([
        api(app.url, 'PATCH', `/orgs/${orgId}/members/${b!.id}`, { session: a!.session, body: { role: 'admin' } }),
        api(app.url, 'DELETE', `/orgs/${orgId}/members/${c!.id}`, { session: b!.session }),
        api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: c!.session }),
        api(app.url, 'PATCH', `/orgs/${orgId}/members/${a!.id}`, { session: c!.session, body: { role: 'engineer' } }),
        api(app.url, 'POST', `/orgs/${orgId}/leave`, { session: a!.session }),
      ]);
      expect((await owners(orgId)).length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('ownership transfer', () => {
  it('target becomes owner and caller becomes admin atomically; audited; old owner loses owner-only rights', async () => {
    const orgId = await newOrg();
    const owner = await actorIn(orgId, 'owner');
    const target = await actorIn(orgId, 'engineer');
    const r = await api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: owner.session, body: { userId: target.id } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ owner: target.id, previousOwner: owner.id, previousOwnerRole: 'admin' });
    expect(await roleOf(orgId, target.id)).toBe('owner');
    expect(await roleOf(orgId, owner.id)).toBe('admin');
    expect(await owners(orgId)).toEqual([target.id]);
    expect(await auditActions(orgId)).toEqual(['org.ownership_transferred']);
    expect((await api(app.url, 'DELETE', `/orgs/${orgId}`, { session: owner.session })).status).toBe(403);
    expect((await api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: owner.session, body: { userId: target.id } })).status).toBe(403);
    expect((await api(app.url, 'DELETE', `/orgs/${orgId}`, { session: target.session })).status).toBe(204);
  });

  it('rejects: non-member target (404, no change), self (400), existing owner (409), non-owner caller (403), unknown/extra body fields (400)', async () => {
    const orgId = await newOrg();
    const owner = await actorIn(orgId, 'owner');
    const co = await actorIn(orgId, 'owner');
    const adm = await actorIn(orgId, 'admin');
    const outsider = await createUser();
    const t = (session: typeof owner.session, body: unknown) => api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session, body });
    expect((await t(owner.session, { userId: outsider.id })).status).toBe(404);
    expect((await t(owner.session, { userId: uuidv7() })).status).toBe(404);
    expect((await t(owner.session, { userId: owner.id })).status).toBe(400);
    expect((await t(owner.session, { userId: co.id })).status).toBe(409);
    expect((await t(adm.session, { userId: adm.id })).status).toBe(403);
    expect((await t(owner.session, { userId: 'nope' })).status).toBe(400);
    expect((await t(owner.session, { userId: adm.id, organizationId: orgId })).status).toBe(400);
    expect(await roleOf(orgId, owner.id)).toBe('owner');
    expect(await roleOf(orgId, adm.id)).toBe('admin');
    expect(await auditActions(orgId)).toEqual([]);
  });

  it('CONCURRENCY: owner A -> X and owner B -> Y at once: owners never reach zero, at most one transfer by the same actor wins', async () => {
    for (let i = 0; i < 4; i++) {
      const orgId = await newOrg();
      const a = await actorIn(orgId, 'owner'); const b = await actorIn(orgId, 'owner');
      const out = await Promise.all([
        api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: a.session, body: { userId: b.id } }),
        api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: b.session, body: { userId: a.id } }),
      ]);
      // both targets are already owners at the start: each is 409 or (after the other won) 403; owners stay >= 1
      expect(out.every((o) => [403, 409].includes(o.status))).toBe(true);
      expect((await owners(orgId)).length).toBeGreaterThanOrEqual(1);
    }
    for (let i = 0; i < 4; i++) {
      const orgId = await newOrg();
      const a = await actorIn(orgId, 'owner'); const x = await actorIn(orgId, 'viewer');
      const out = await Promise.all([
        api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: a.session, body: { userId: x.id } }),
        api(app.url, 'POST', `/orgs/${orgId}/ownership-transfer`, { session: a.session, body: { userId: x.id } }),
      ]);
      expect(out.map((o) => o.status).sort()).toEqual([200, 403]); // the loser sees A already demoted
      expect(await owners(orgId)).toEqual([x.id]);
      expect(await roleOf(orgId, a.id)).toBe('admin');
    }
    void createSession;
  });
});
