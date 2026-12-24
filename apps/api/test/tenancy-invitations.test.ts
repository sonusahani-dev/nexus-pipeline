// Invitation lifecycle and abuse matrix. Real HTTP + PostgreSQL; tokens are read from the in-memory InvitationNotifier outbox.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { api, bootApp, createSession, createUser, dbs, pools, type Booted } from './helpers.js';
import { INVITATION_NOTIFIER, LoggingInvitationNotifier } from '../src/modules/tenancy/index.js';
import { actorIn, auditActions, newOrg, roleOf, world } from './tenancy-support.js';

let app: Booted;
let outbox: LoggingInvitationNotifier;
beforeAll(async () => { app = await bootApp(); outbox = app.app.get(INVITATION_NOTIFIER, { strict: false }) as LoggingInvitationNotifier; });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const email = () => `inv-${uuidv7().slice(-12)}@example.test`;

async function invite(w: Awaited<ReturnType<typeof world>>, to: string, role = 'viewer', as: 'actor' | 'boss' = 'actor') {
  const res = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w[as].session, body: { email: to, role } });
  return { res, token: outbox.lastFor(to)?.token ?? '' };
}
const accept = (session: Awaited<ReturnType<typeof createSession>>, token: string) => api(app.url, 'POST', '/invitations/accept', { session, body: { token } });
async function invRow(orgId: string, id: string) {
  return (await withTenant(dbs.owner, orgId, (tx) => tx.select().from(schema.invitations).where(eq(schema.invitations.id, id))))[0]!;
}
async function memberCount(orgId: string, userId: string) {
  return (await withTenant(dbs.owner, orgId, (tx) => tx.select().from(schema.organizationMembers).where(eq(schema.organizationMembers.userId, userId)))).filter((r) => r.organizationId === orgId).length;
}

describe('invitation happy path', () => {
  it('create (admin) -> notifier gets a 256-bit token -> list never exposes it -> invitee accepts -> member with invited role, audited, single use', async () => {
    const w = await world('admin');
    const to = email();
    const { res, token } = await invite(w, to, 'engineer');
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ email: to, role: 'engineer', status: 'pending' });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(outbox.lastFor(to)!.acceptUrl).toContain(`/invitations/accept?token=${token}`);
    expect(JSON.stringify(res.json)).not.toContain(token);

    const row = await invRow(w.orgId, res.json.id);
    expect(row.tokenHash.length).toBe(32); // only the SHA-256 is stored
    expect(row.tokenHash.toString('utf8')).not.toContain(token);
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(6.9 * 86400_000);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(7 * 86400_000);

    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/invitations`, { session: w.actor.session });
    expect(JSON.stringify(list.json)).not.toContain(token);
    expect(JSON.stringify(list.json)).not.toMatch(/token/i);
    expect(list.json.invitations[0]).toMatchObject({ email: to, status: 'pending' });

    const invitee = await createUser({ email: to }); const s = await createSession(invitee.id);
    const ok = await accept(s, token);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ organizationId: w.orgId, role: 'engineer' });
    expect(await roleOf(w.orgId, invitee.id)).toBe('engineer');
    expect((await invRow(w.orgId, res.json.id))).toMatchObject({ acceptedBy: invitee.id });
    expect(await auditActions(w.orgId)).toEqual(expect.arrayContaining(['invitation.created', 'invitation.accepted']));
    // the new member can use the org immediately
    expect((await api(app.url, 'GET', `/orgs/${w.orgId}`, { session: s })).status).toBe(200);
  });

  it('invitee email matching is case-insensitive on input (stored lower-case)', async () => {
    const w = await world('admin');
    const to = email();
    const r = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: ` ${to.toUpperCase()} `, role: 'viewer' } });
    expect(r.status).toBe(201);
    expect(r.json.email).toBe(to);
  });
});

describe('invitation abuse matrix', () => {
  it('replay: a second accept of the same token is refused and does not change anything', async () => {
    const w = await world('admin'); const to = email();
    const { token } = await invite(w, to);
    const u = await createUser({ email: to }); const s = await createSession(u.id);
    expect((await accept(s, token)).status).toBe(200);
    const replay = await accept(s, token);
    expect(replay.status).toBe(410);
    expect(replay.json.code).toBe('invitation_invalid');
    // a removed member cannot rejoin by replaying
    await api(app.url, 'DELETE', `/orgs/${w.orgId}/members/${u.id}`, { session: w.boss.session });
    expect((await accept(s, token)).status).toBe(410);
    expect(await roleOf(w.orgId, u.id)).toBeNull();
  });

  it('wrong user (other verified account) is 403 without revealing the invited email, and the invitation stays usable', async () => {
    const w = await world('admin'); const to = email();
    const { res, token } = await invite(w, to);
    const thief = await createUser(); const ts = await createSession(thief.id);
    const r = await accept(ts, token);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.json)).not.toContain(to);
    expect(JSON.stringify(r.json)).not.toContain(to.split('@')[0]!);
    expect(await roleOf(w.orgId, thief.id)).toBeNull();
    expect((await invRow(w.orgId, res.json.id)).acceptedAt).toBeNull();
    const rightful = await createUser({ email: to }); const rs = await createSession(rightful.id);
    expect((await accept(rs, token)).status).toBe(200);
  });

  it('unverified account with the matching email is refused (403)', async () => {
    const w = await world('admin'); const to = email();
    const { token } = await invite(w, to);
    const u = await createUser({ email: to, verified: false }); const s = await createSession(u.id);
    expect((await accept(s, token)).status).toBe(403);
    expect(await roleOf(w.orgId, u.id)).toBeNull();
  });

  it('near-miss emails do not match (plus-addressing, different domain)', async () => {
    const w = await world('admin');
    const local = `near-${uuidv7().slice(-8)}`;
    const to = `${local}@example.test`;
    const { token } = await invite(w, to);
    for (const e of [`${local}+x@example.test`, `${local}@example.test.evil`, `x${local}@example.test`]) {
      const u = await createUser({ email: e }); const s = await createSession(u.id);
      expect((await accept(s, token)).status, e).toBe(403);
    }
  });

  it('expired invitation is refused with the same uniform error', async () => {
    const w = await world('admin'); const to = email();
    const { res, token } = await invite(w, to);
    await withTenant(dbs.owner, w.orgId, (tx) => tx.update(schema.invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.invitations.id, res.json.id)));
    const u = await createUser({ email: to }); const s = await createSession(u.id);
    const r = await accept(s, token);
    expect(r.status).toBe(410);
    expect(r.json.code).toBe('invitation_invalid');
    expect(await roleOf(w.orgId, u.id)).toBeNull();
    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/invitations`, { session: w.actor.session });
    expect(list.json.invitations.find((i: any) => i.id === res.json.id).status).toBe('expired');
  });

  it('revoked invitation is refused; unknown and tampered tokens give the identical response', async () => {
    const w = await world('admin'); const to = email();
    const { res, token } = await invite(w, to);
    const u = await createUser({ email: to }); const s = await createSession(u.id);
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/invitations/${res.json.id}`, { session: w.actor.session })).status).toBe(204);
    const revoked = await accept(s, token);
    const tampered = await accept(s, token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'));
    const unknown = await accept(s, 'x'.repeat(43));
    const truncated = await accept(s, token.slice(0, 30));
    for (const r of [revoked, tampered, unknown]) expect([r.status, r.json.code, r.json.detail]).toEqual([410, 'invitation_invalid', revoked.json.detail]);
    expect(truncated.status).toBe(410);
    expect(await roleOf(w.orgId, u.id)).toBeNull();
    expect(await auditActions(w.orgId)).toContain('invitation.revoked');
    // revoking again is a conflict, not a success
    expect((await api(app.url, 'DELETE', `/orgs/${w.orgId}/invitations/${res.json.id}`, { session: w.actor.session })).status).toBe(409);
  });

  it('race: two simultaneous accepts of one token produce exactly one membership and one 200', async () => {
    for (let i = 0; i < 3; i++) {
      const w = await world('admin'); const to = email();
      const { res, token } = await invite(w, to, 'admin');
      const u = await createUser({ email: to });
      const [s1, s2] = await Promise.all([createSession(u.id), createSession(u.id)]);
      const out = await Promise.all([accept(s1, token), accept(s2, token)]);
      expect(out.map((o) => o.status).sort()).toEqual([200, 410]);
      expect(await memberCount(w.orgId, u.id)).toBe(1);
      expect((await invRow(w.orgId, res.json.id)).acceptedBy).toBe(u.id);
      expect((await auditActions(w.orgId)).filter((a) => a === 'invitation.accepted')).toHaveLength(1);
    }
  });

  it('invitation for an already-deleted organization cannot be accepted', async () => {
    const w = await world('owner'); const to = email();
    const { token } = await invite(w, to, 'viewer', 'boss');
    await api(app.url, 'DELETE', `/orgs/${w.orgId}`, { session: w.actor.session });
    const u = await createUser({ email: to }); const s = await createSession(u.id);
    expect((await accept(s, token)).status).toBe(410);
    expect(await roleOf(w.orgId, u.id)).toBeNull();
  });

  it('role above the inviter, owner role, and unknown roles are rejected', async () => {
    const w = await world('admin');
    for (const role of ['owner', 'superadmin', '', 'ADMIN']) {
      const r = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: email(), role } });
      expect(r.status, role).toBe(400);
    }
    const owner = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.boss.session, body: { email: email(), role: 'owner' } });
    expect(owner.status).toBe(400); // ownership is never invited, even by an owner
    // engineers/viewers cannot invite at all
    const eng = await actorIn(w.orgId, 'engineer');
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: eng.session, body: { email: email(), role: 'viewer' } })).status).toBe(403);
    // an admin demoted concurrently-in-time cannot exceed: simulate by demoting then inviting with the stale session
    const adm = await actorIn(w.orgId, 'admin');
    await api(app.url, 'PATCH', `/orgs/${w.orgId}/members/${adm.id}`, { session: w.boss.session, body: { role: 'engineer' } });
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: adm.session, body: { email: email(), role: 'admin' } })).status).toBe(403);
  });

  it('inviting an existing member is a conflict; an invitation row is not created', async () => {
    const w = await world('admin');
    const r = await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: w.victim.email, role: 'viewer' } });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('already_member');
    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/invitations`, { session: w.actor.session });
    expect(list.json.invitations).toEqual([]);
  });

  it('re-inviting revokes the previous pending invitation atomically (old token dies, new one works, one pending row)', async () => {
    const w = await world('admin'); const to = email();
    const first = await invite(w, to, 'viewer');
    const second = await invite(w, to, 'engineer');
    expect(second.res.status).toBe(201);
    expect(second.token).not.toBe(first.token);
    const u = await createUser({ email: to }); const s = await createSession(u.id);
    expect((await accept(s, first.token)).status).toBe(410);
    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/invitations`, { session: w.actor.session });
    expect(list.json.invitations.filter((i: any) => i.status === 'pending')).toHaveLength(1);
    expect((await accept(s, second.token)).json.role).toBe('engineer');
  });

  it('two simultaneous invitations for the same email leave exactly one pending (partial unique index), never a 500', async () => {
    const w = await world('admin'); const to = email();
    const out = await Promise.all([0, 1, 2].map(() => api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: to, role: 'viewer' } })));
    for (const o of out) expect([201, 409]).toContain(o.status);
    expect(out.some((o) => o.status === 201)).toBe(true);
    const list = await api(app.url, 'GET', `/orgs/${w.orgId}/invitations`, { session: w.actor.session });
    expect(list.json.invitations.filter((i: any) => i.status === 'pending')).toHaveLength(1);
  });

  it('strict bodies: unknown fields (organizationId, invitedBy, token) are 400; accept requires a session and CSRF', async () => {
    const w = await world('admin');
    for (const extra of [{ organizationId: uuidv7() }, { invitedBy: uuidv7() }, { token: 'abc' }, { expiresAt: '2099-01-01' }]) {
      expect((await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: email(), role: 'viewer', ...extra } })).status).toBe(400);
    }
    expect((await api(app.url, 'POST', `/orgs/${w.orgId}/invitations`, { session: w.actor.session, body: { email: 'not-an-email', role: 'viewer' } })).status).toBe(400);
    const u = await createUser(); const s = await createSession(u.id);
    expect((await api(app.url, 'POST', '/invitations/accept', { session: s, body: { token: 'x'.repeat(43), orgId: w.orgId } })).status).toBe(400);
    expect((await api(app.url, 'POST', '/invitations/accept', { body: { token: 'x'.repeat(43) } })).status).toBe(401);
    expect((await api(app.url, 'POST', '/invitations/accept', { session: s, body: { token: 'x'.repeat(43) }, csrf: false })).status).toBe(403);
  });

  it('an invitation of another org cannot be listed or revoked through this org path', async () => {
    const a = await world('admin'); const b = await world('admin');
    const { res } = await invite(b, email());
    expect((await api(app.url, 'DELETE', `/orgs/${a.orgId}/invitations/${res.json.id}`, { session: a.actor.session })).status).toBe(404);
    expect((await invRow(b.orgId, res.json.id)).revokedAt).toBeNull();
    expect((await api(app.url, 'DELETE', `/orgs/${a.orgId}/invitations/${uuidv7()}`, { session: a.actor.session })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${a.orgId}/invitations/not-a-uuid`, { session: a.actor.session })).status).toBe(404);
    void newOrg;
  });
});
