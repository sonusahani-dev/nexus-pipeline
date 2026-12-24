// Tenancy: endpoint x role matrix, non-member 404, cross-org isolation, escalation, switching, audit, RLS. Real HTTP + PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createPool, makeDb, requireEnv, schema, withTenant, withUser } from '@nexus/database';
import { uuidv7, type Role } from '@nexus/shared';
import { api, bootApp, createSession, createUser, dbs, pools, type Booted } from './helpers.js';
import { actorIn, auditActions, auditRows, insertInvitation, lastOrg, newOrg, owners, roleOf, world } from './tenancy-support.js';

let app: Booted;
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 2 });
const appDb = makeDb(appPool);

beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const ROLES_ALL: Role[] = ['viewer', 'engineer', 'admin', 'owner'];

type W = Awaited<ReturnType<typeof world>>;
interface Case { name: string; method: string; path: (w: W, inv: string) => string; body?: (w: W) => unknown; expected: Record<Role, number> }
const E = (v: number, e: number, a: number, o: number): Record<Role, number> => ({ viewer: v, engineer: e, admin: a, owner: o });

const CASES: Case[] = [
  { name: 'get org', method: 'GET', path: (w) => `/orgs/${w.orgId}`, expected: E(200, 200, 200, 200) },
  { name: 'rename org', method: 'PATCH', path: (w) => `/orgs/${w.orgId}`, body: () => ({ name: 'Renamed Org' }), expected: E(403, 403, 200, 200) },
  { name: 'delete org', method: 'DELETE', path: (w) => `/orgs/${w.orgId}`, expected: E(403, 403, 403, 204) },
  { name: 'activate', method: 'POST', path: (w) => `/orgs/${w.orgId}/activate`, expected: E(200, 200, 200, 200) },
  { name: 'list members', method: 'GET', path: (w) => `/orgs/${w.orgId}/members`, expected: E(200, 200, 200, 200) },
  { name: 'change role', method: 'PATCH', path: (w) => `/orgs/${w.orgId}/members/${w.victim.id}`, body: () => ({ role: 'engineer' }), expected: E(403, 403, 200, 200) },
  { name: 'remove member', method: 'DELETE', path: (w) => `/orgs/${w.orgId}/members/${w.victim.id}`, expected: E(403, 403, 204, 204) },
  { name: 'leave', method: 'POST', path: (w) => `/orgs/${w.orgId}/leave`, expected: E(204, 204, 204, 204) },
  { name: 'ownership transfer', method: 'POST', path: (w) => `/orgs/${w.orgId}/ownership-transfer`, body: (w) => ({ userId: w.victim.id }), expected: E(403, 403, 403, 200) },
  { name: 'invite', method: 'POST', path: (w) => `/orgs/${w.orgId}/invitations`, body: () => ({ email: `new-${uuidv7()}@example.test`, role: 'viewer' }), expected: E(403, 403, 201, 201) },
  { name: 'list invitations', method: 'GET', path: (w) => `/orgs/${w.orgId}/invitations`, expected: E(403, 403, 200, 200) },
  { name: 'revoke invitation', method: 'DELETE', path: (w, inv) => `/orgs/${w.orgId}/invitations/${inv}`, expected: E(403, 403, 204, 204) },
  { name: 'audit logs', method: 'GET', path: (w) => `/orgs/${w.orgId}/audit-logs`, expected: E(403, 403, 200, 200) },
];

describe('endpoint x role matrix', () => {
  for (const c of CASES) {
    for (const role of ROLES_ALL) {
      it(`${c.name} as ${role} -> ${c.expected[role]}`, async () => {
        const w = await world(role);
        const inv = await insertInvitation(w.orgId, w.boss.id, `pending-${uuidv7()}@example.test`, 'viewer');
        const res = await api(app.url, c.method, c.path(w, inv), { session: w.actor.session, ...(c.body ? { body: c.body(w) } : {}) });
        expect(res.status).toBe(c.expected[role]);
      });
    }
  }
});

describe('non-members and unauthenticated callers', () => {
  it('a non-member gets 404 on EVERY /orgs/:orgId/* route (indistinguishable from a missing org)', async () => {
    const w = await world('owner');
    const outsider = await actorIn(await newOrg(), 'owner');
    const inv = await insertInvitation(w.orgId, w.boss.id, `p-${uuidv7()}@example.test`, 'viewer');
    for (const c of CASES) {
      const res = await api(app.url, c.method, c.path(w, inv), { session: outsider.session, ...(c.body ? { body: c.body(w) } : {}) });
      expect(res.status, c.name).toBe(404);
      const ghost = await api(app.url, c.method, c.path(w, inv).replace(w.orgId, uuidv7()), { session: outsider.session, ...(c.body ? { body: c.body(w) } : {}) });
      expect(ghost.status, `${c.name} (nonexistent org)`).toBe(404);
      expect(ghost.json.code).toBe(res.json.code);
    }
    expect(await roleOf(w.orgId, w.victim.id)).toBe('viewer'); // nothing happened
    expect((await api(app.url, 'GET', '/orgs/not-a-uuid', { session: outsider.session })).status).toBe(404);
  });

  it('401 without a session, 403 without CSRF on state-changing routes', async () => {
    const w = await world('owner');
    expect((await api(app.url, 'GET', '/orgs')).status).toBe(401);
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}`)).status).toBe(401);
    expect((await api(app.url, 'POST', '/orgs', { body: { name: 'Nope' } })).status).toBe(401);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: w.actor.session, body: { name: 'Nope' }, csrf: false })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: w.actor.session, body: { name: 'Nope' }, csrf: 'wrong' })).status).toBe(403);
    expect((await api(app.url, 'POST', '/invitations/accept', { session: w.actor.session, body: { token: 'x'.repeat(43) }, csrf: false })).status).toBe(403);
  });
});

describe('organizations', () => {
  it('create: verified user becomes owner, slug generated, audit org.created; list shows role', async () => {
    const u = await createUser(); const s = await createSession(u.id);
    const res = await api(app.url, 'POST', '/orgs', { session: s, body: { name: '  Acme Çorp & Sons!  ' } });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ name: 'Acme Çorp & Sons!', role: 'owner' });
    expect(res.json.slug).toMatch(/^acme-corp-sons-[0-9a-f]{6}$/);
    expect(await roleOf(res.json.id, u.id)).toBe('owner');
    expect(await auditActions(res.json.id)).toEqual(['org.created']);
    const list = await api(app.url, 'GET', '/orgs', { session: s });
    expect(list.json.organizations.map((o: any) => [o.id, o.role])).toEqual([[res.json.id, 'owner']]);
    // two orgs with the same name get distinct slugs
    const again = await api(app.url, 'POST', '/orgs', { session: s, body: { name: 'Acme Çorp & Sons!' } });
    expect(again.json.slug).not.toBe(res.json.slug);
  });

  it('create: unverified email is refused (403) and nothing is written', async () => {
    const u = await createUser({ verified: false }); const s = await createSession(u.id);
    const res = await api(app.url, 'POST', '/orgs', { session: s, body: { name: 'Unverified Inc' } });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('email_not_verified');
    // the guard now rejects unverified sessions everywhere, so the list is refused too; nothing was written
    expect((await api(app.url, 'GET', '/orgs', { session: s })).status).toBe(403);
    expect((await pools.owner.query('SELECT 1 FROM organization_members WHERE user_id = $1', [u.id])).rowCount).toBe(0);
  });

  it('validation: unknown fields (including organizationId/id/slug/role), bad names and malformed JSON are 400', async () => {
    const u = await createUser(); const s = await createSession(u.id);
    for (const body of [{ name: 'Good Name', organizationId: uuidv7() }, { name: 'Good Name', slug: 'x' }, { name: 'Good Name', role: 'owner' }, { name: 'x' }, { name: 5 }, {}, { name: 'a'.repeat(101) }]) {
      const r = await api(app.url, 'POST', '/orgs', { session: s, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.code).toBe('validation_failed');
    }
    const bad = await fetch(`${app.url}/api/v1/orgs`, { method: 'POST', headers: { cookie: s.cookie, 'x-nexus-csrf': s.csrf, 'content-type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
    const w = await world('admin');
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: w.actor.session, body: { name: 'Fine Name', organizationId: uuidv7() } })).status).toBe(400);
  });

  it('rename and soft delete: audited; after delete membership resolves to null (404) and the org leaves the list', async () => {
    const w = await world('owner');
    const r = await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: w.actor.session, body: { name: 'Better Name' } });
    expect(r.json.name).toBe('Better Name');
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}`, { session: w.actor.session })).status).toBe(204);
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}`, { session: w.actor.session })).status).toBe(404);
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}/members`, { session: w.boss.session })).status).toBe(404);
    expect((await api(app.url, 'GET', '/orgs', { session: w.actor.session })).json.organizations.find((o: any) => o.id === w.orgId)).toBeUndefined();
    const actions = await auditActions(w.orgId);
    expect(actions).toContain('org.updated');
    expect(actions).toContain('org.deleted');
    const [org] = await withTenant(dbs.owner, w.orgId, (tx) => tx.select().from(schema.organizations).where(eq(schema.organizations.id, w.orgId)));
    expect(org?.deletedAt).toBeInstanceOf(Date); // soft delete: the row stays
  });
});

describe('cross-organization isolation', () => {
  it('resource ids of org B used under org A paths return 404 and change nothing', async () => {
    const a = await world('admin'); // actor is admin of A
    const b = await world('owner');
    const bInv = await insertInvitation(b.orgId, b.boss.id, `b-${uuidv7()}@example.test`, 'viewer');
    const s = a.actor.session;

    expect((await api(app.url, 'PATCH', `/orgs/${a.orgId}/members/${b.victim.id}`, { session: s, body: { role: 'admin' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${a.orgId}/members/${b.victim.id}`, { session: s })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${a.orgId}/invitations/${bInv}`, { session: s })).status).toBe(404);
    expect(await roleOf(b.orgId, b.victim.id)).toBe('viewer');
    const [still] = await withTenant(dbs.owner, b.orgId, (tx) => tx.select().from(schema.invitations).where(eq(schema.invitations.id, bInv)));
    expect(still?.revokedAt).toBeNull();

    // owner of A: transfer ownership to a member of B is a 404 as well
    const aOwner = a.boss;
    expect((await api(app.url, 'POST', `/orgs/${a.orgId}/ownership-transfer`, { session: aOwner.session, body: { userId: b.victim.id } })).status).toBe(404);
    expect(await roleOf(a.orgId, aOwner.id)).toBe('owner');

    // direct access to org B paths
    for (const [m, p, body] of [['GET', `/orgs/${b.orgId}`], ['GET', `/orgs/${b.orgId}/members`], ['PATCH', `/orgs/${b.orgId}`, { name: 'Hijacked' }], ['DELETE', `/orgs/${b.orgId}`]] as Array<[string, string, unknown?]>) {
      expect((await api(app.url, m, p, { session: s, ...(body ? { body } : {}) })).status).toBe(404);
    }
    expect((await auditRows(a.orgId)).every((r) => r.organizationId === a.orgId)).toBe(true);
    expect(await auditActions(b.orgId)).toEqual([]);
  });

  it('an invitation of org B is not visible in org A invitation list', async () => {
    const a = await world('admin'); const b = await world('admin');
    await insertInvitation(b.orgId, b.boss.id, 'secret-b@example.test', 'viewer');
    const r = await api(app.url, 'GET', `/orgs/${a.orgId}/invitations`, { session: a.actor.session });
    expect(JSON.stringify(r.json)).not.toContain('secret-b@example.test');
  });
});

describe('privilege escalation is denied', () => {
  it('admin cannot promote self (or anyone) to owner, demote another admin, remove an owner, or touch owners', async () => {
    const w = await world('admin');
    const otherAdmin = await actorIn(w.orgId, 'admin');
    const s = w.actor.session;
    const self = await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.actor.id}`, { session: s, body: { role: 'owner' } });
    expect(self.status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: s, body: { role: 'owner' } })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${otherAdmin.id}`, { session: s, body: { role: 'viewer' } })).status).toBe(403);
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${otherAdmin.id}`, { session: s })).status).toBe(403);
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${w.boss.id}`, { session: s })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.boss.id}`, { session: s, body: { role: 'viewer' } })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.actor.id}`, { session: s, body: { role: 'viewer' } })).status).toBe(403); // no self-demotion trick either
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/ownership-transfer`, { session: s, body: { userId: w.actor.id } })).status).toBe(403);
    expect(await roleOf(w.orgId, w.actor.id)).toBe('admin');
    expect(await roleOf(w.orgId, otherAdmin.id)).toBe('admin');
    expect(await roleOf(w.orgId, w.boss.id)).toBe('owner');
    expect(await auditActions(w.orgId)).toEqual([]);
  });

  it('engineer and viewer cannot invite or manage; admin can grant up to admin but never owner; owner role is unreachable by PATCH', async () => {
    const w = await world('engineer');
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: 'x@example.test', role: 'admin' } })).status).toBe(403);
    const adm = await actorIn(w.orgId, 'admin');
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: adm.session, body: { role: 'admin' } })).status).toBe(200);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: adm.session, body: { role: 'owner' } })).status).toBe(403);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.boss.session, body: { role: 'owner' } })).status).toBe(403); // even an owner: transfer only
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.boss.session, body: { role: 'superuser' } })).status).toBe(400);
  });

  it('role changes and removals of a non-member target are 404, malformed ids are 404', async () => {
    const w = await world('admin');
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${uuidv7()}`, { session: w.actor.session, body: { role: 'viewer' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/nope`, { session: w.actor.session })).status).toBe(404);
  });
});

describe('members: mutations, audit and activation cleanup', () => {
  it('list members exposes email/name/role only; role change, removal and leave are audited', async () => {
    const w = await world('admin');
    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/members`, { session: w.actor.session });
    expect(list.status).toBe(200);
    expect(list.json.members).toHaveLength(3);
    for (const m of list.json.members) expect(Object.keys(m).sort()).toEqual(['email', 'joinedAt', 'name', 'role', 'userId']);
    expect((await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.actor.session, body: { role: 'engineer' } })).json).toEqual({ userId: w.victim.id, role: 'engineer' });
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.actor.session })).status).toBe(204);
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/leave`, { session: w.actor.session })).status).toBe(204);
    expect(await auditActions(w.orgId)).toEqual(['member.left', 'member.removed', 'member.role_changed']);
    // removed users lose access immediately
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}`, { session: w.victim.session })).status).toBe(404);
    const row = (await auditRows(w.orgId)).find((r) => r.action === 'member.role_changed')!;
    expect(row).toMatchObject({ actorId: w.actor.id, targetId: w.victim.id, data: { from: 'viewer', to: 'engineer' } });
  });

  it('role change and removal clear the target sessions last_org_id when it equals this org', async () => {
    const w = await world('admin');
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/activate`, { session: w.victim.session })).status).toBe(200);
    expect(await lastOrg(w.victim.session.sessionId)).toBe(w.orgId);
    await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.actor.session, body: { role: 'engineer' } });
    expect(await lastOrg(w.victim.session.sessionId)).toBeNull();
    await api(app.url, 'POST', `/orgs/${w.orgId}/activate`, { session: w.victim.session });
    await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: w.actor.session });
    expect(await lastOrg(w.victim.session.sessionId)).toBeNull();
  });
});

describe('organization switching', () => {
  it('activate stores last_org_id only for member orgs; a non-member org is 404 and the value is unchanged', async () => {
    const u = await createUser(); const s = await createSession(u.id);
    const o1 = (await api(app.url, 'POST', '/orgs', { session: s, body: { name: 'First Org' } })).json.id;
    const o2 = (await api(app.url, 'POST', '/orgs', { session: s, body: { name: 'Second Org' } })).json.id;
    const foreign = await newOrg();
    expect((await api(app.url, 'GET', '/orgs', { session: s })).json.lastOrgId).toBeNull();
    expect((await api(app.url, 'POST', `/orgs/${o1}/activate`, { session: s })).json).toEqual({ lastOrgId: o1 });
    expect((await api(app.url, 'GET', '/orgs', { session: s })).json.lastOrgId).toBe(o1);
    expect((await api(app.url, 'POST', `/orgs/${foreign}/activate`, { session: s })).status).toBe(404);
    expect(await lastOrg(s.sessionId)).toBe(o1);
    await api(app.url, 'POST', `/orgs/${o2}/activate`, { session: s });
    expect(await lastOrg(s.sessionId)).toBe(o2);
    // only THIS session is affected
    const other = await createSession(u.id);
    expect(await lastOrg(other.sessionId)).toBeNull();
    // a stale/forged last_org_id (owner-set) is never echoed back: the list only reports orgs the user still belongs to
    await pools.owner.query('UPDATE user_sessions SET last_org_id = $1 WHERE id = $2', [foreign, other.sessionId]);
    expect((await api(app.url, 'GET', '/orgs', { session: other })).json.lastOrgId).toBeNull();
    // and it grants nothing: the foreign org stays 404
    expect((await api(app.url, 'GET', `/orgs/${foreign}`, { session: other })).status).toBe(404);
  });
});

describe('audit log', () => {
  it('every mutation writes an audit row in its transaction; secrets are not stored', async () => {
    const w = await world('owner');
    const s = w.actor.session;
    await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: s, body: { name: 'Audited' } });
    await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.victim.id}`, { session: s, body: { role: 'admin' } });
    const inv = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: s, body: { email: 'aud@example.test', role: 'viewer' } });
    await api(app.url, 'DELETE', `/orgs/${w.orgId}/invitations/${inv.json.id}`, { session: s });
    await api(app.url, 'POST', `/orgs/${w.orgId}/ownership-transfer`, { session: s, body: { userId: w.victim.id } });
    const actions = await auditActions(w.orgId);
    for (const a of ['org.updated', 'member.role_changed', 'invitation.created', 'invitation.revoked', 'org.ownership_transferred']) expect(actions).toContain(a);
    const rows = await auditRows(w.orgId);
    expect(JSON.stringify(rows)).not.toMatch(/token/i);
    for (const r of rows) { expect(r.actorId).toBe(w.actor.id); expect(r.requestId).toBeTruthy(); }
  });

  it('failed actions leave no audit row, and a failure after recordAudit rolls it back', async () => {
    const w = await world('admin');
    const before = (await auditRows(w.orgId)).length;
    await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${w.boss.id}`, { session: w.actor.session, body: { role: 'viewer' } }); // 403
    await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${uuidv7()}`, { session: w.actor.session }); // 404
    expect((await auditRows(w.orgId)).length).toBe(before);
    // same-transaction guarantee
    const { recordAudit } = await import('../src/modules/platform/index.js');
    await expect(withTenant(appPoolDb(), w.orgId, async (tx) => {
      await recordAudit(tx, { organizationId: w.orgId, actorType: 'user', actorId: w.actor.id, action: 'test.rolled_back' });
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await auditActions(w.orgId)).not.toContain('test.rolled_back');
  });

  it('keyset pagination by (occurred_at, id): stable, no duplicates, limit <= 100, bad cursors rejected', async () => {
    const w = await world('admin');
    for (let i = 0; i < 7; i++) await api(app.url, 'PATCH', `/orgs/${w.orgId}`, { session: w.actor.session, body: { name: `Name ${i} here` } });
    const all: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await api(app.url, 'GET', `/orgs/${w.orgId}/audit-logs?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { session: w.actor.session });
      expect(r.status).toBe(200);
      expect(r.json.items.length).toBeLessThanOrEqual(3);
      all.push(...r.json.items.map((i: any) => i.id));
      cursor = r.json.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(all).size).toBe(7);
    expect(all).toEqual((await auditRows(w.orgId)).map((r) => r.id)); // same order as (occurred_at desc, id desc)
    for (const q of ['limit=101', 'limit=0', 'limit=abc', 'cursor=garbage', 'extra=1', `cursor=${Buffer.from("x|y").toString('base64url')}`]) {
      expect((await api(app.url, 'GET', `/orgs/${w.orgId}/audit-logs?${q}`, { session: w.actor.session })).status, q).toBe(400);
    }
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}/audit-logs?limit=100`, { session: w.actor.session })).status).toBe(200);
  });
});

function appPoolDb() { return appDb; }

describe('RLS: user context cannot write memberships (SQL level, app role)', () => {
  it('with only app.user_id: sees own memberships only, cannot insert/update/delete members, cannot read invitations or audit logs, cannot create orgs', async () => {
    const w = await world('admin');
    const other = await world('owner');
    await insertInvitation(w.orgId, w.boss.id, 'rls@example.test', 'viewer');
    const me = w.actor.id;

    const seen = await withUser(appDb, me, (tx) => tx.select().from(schema.organizationMembers));
    expect(seen.map((r) => r.userId)).toEqual([me]);

    await expect(withUser(appDb, me, (tx) => tx.insert(schema.organizationMembers).values({ id: uuidv7(), organizationId: w.orgId, userId: me, role: 'owner' }))).rejects.toThrow();
    await expect(withUser(appDb, me, (tx) => tx.insert(schema.organizationMembers).values({ id: uuidv7(), organizationId: other.orgId, userId: me, role: 'owner' }))).rejects.toThrow();
    const upd = await withUser(appDb, me, (tx) => tx.update(schema.organizationMembers).set({ role: 'owner' }).returning());
    expect(upd).toEqual([]);
    const del = await withUser(appDb, w.boss.id, (tx) => tx.delete(schema.organizationMembers).returning());
    expect(del).toEqual([]);
    expect(await withUser(appDb, me, (tx) => tx.select().from(schema.invitations))).toEqual([]);
    expect(await withUser(appDb, me, (tx) => tx.select().from(schema.auditLogs))).toEqual([]);
    await expect(withUser(appDb, me, (tx) => tx.insert(schema.organizations).values({ id: uuidv7(), name: 'x', slug: `x-${uuidv7()}` }))).rejects.toThrow();
    await expect(withUser(appDb, me, (tx) => tx.insert(schema.auditLogs).values({ id: uuidv7(), organizationId: w.orgId, actorType: 'user', action: 'forged' }))).rejects.toThrow();

    expect(await roleOf(w.orgId, me)).toBe('admin');
    expect(await owners(w.orgId)).toContain(w.boss.id);
    // missing context at all: fail closed
    expect(await appDb.select().from(schema.organizationMembers)).toEqual([]);
  });

  it('a tenant context for org A cannot write membership rows of org B', async () => {
    const a = await world('owner'); const b = await world('owner');
    await expect(withTenant(appDb, a.orgId, (tx) => tx.insert(schema.organizationMembers).values({ id: uuidv7(), organizationId: b.orgId, userId: a.actor.id, role: 'owner' }), { userId: a.actor.id })).rejects.toThrow();
    expect(await roleOf(b.orgId, a.actor.id)).toBeNull();
  });
});
