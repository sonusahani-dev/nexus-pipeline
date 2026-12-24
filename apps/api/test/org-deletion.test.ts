// Task 3.0b (FD-6 part 1): organization deletion revokes access and credentials immediately, in ONE transaction.
// Data deletion (purge-organization, retention duration) is NOT part of this milestone and is not tested here.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, makeDb, requireEnv, type Db } from '@nexus/database';
import { hashToken, newOpaqueToken, OrgDeletionRegistry } from '../src/modules/platform/index.js';
import { ApiKeyService, KEY_CACHE_TTL_MS } from '../src/modules/catalog/api-key.service.js';
import { api, bootApp, event, pools, post, tenant, createSession, createUser, type Booted } from './helpers.js';
import { actorIn, addMember, auditRows, insertInvitation, lastOrg, roleOf } from './tenancy-support.js';
import { ownerQuery } from './catalog-util.js';

let app: Booted;
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 3 });
const appDb: Db = makeDb(appPool);
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const ingest = (key: string) => post(app.url, { key, body: { schema_version: 1, events: [event()] } });
const del = (orgId: string, session: Awaited<ReturnType<typeof createSession>>) => api(app.url, 'DELETE', `/orgs/${orgId}`, { session });
const keyRows = async (orgId: string) => (await ownerQuery(orgId, 'SELECT id, status, revoked_at FROM api_keys WHERE organization_id = $1 ORDER BY created_at', [orgId])).rows;
const invRows = async (orgId: string) => (await ownerQuery(orgId, 'SELECT id, accepted_at, revoked_at FROM invitations WHERE organization_id = $1', [orgId])).rows;
const orgRow = async (orgId: string) => (await ownerQuery(orgId, 'SELECT deleted_at FROM organizations WHERE id = $1', [orgId])).rows[0];

/** Org with an owner who can delete it. `tenant()` seeds a project, one production key and the environments. */
async function setup() {
  const t = await tenant('orgdel');
  const owner = await actorIn(t.organizationId, 'owner');
  return { t, owner };
}

describe('immediate revocation of API keys', () => {
  it('a cached key stops ingesting at once on the same instance, and the organization is deleted', async () => {
    const { t, owner } = await setup();
    expect((await ingest(t.apiKey)).status).toBe(202); // warms the key cache
    expect((await ingest(t.apiKey)).status).toBe(202);
    const r = await del(t.organizationId, owner.session);
    expect(r.status).toBe(204);
    const after = await ingest(t.apiKey);
    expect(after.status).toBe(401); // immediate, no 30 s window on this instance
    expect(after.json.detail).toMatch(/revoked|invalid/);
    expect((await orgRow(t.organizationId)).deleted_at).not.toBeNull();
  });

  it('every non-revoked key (active and rotating) is revoked; an already revoked key keeps its ORIGINAL revoked_at', async () => {
    const { t, owner } = await setup();
    const earlier = new Date(Date.now() - 3 * 86400_000);
    await ownerQuery(t.organizationId, `INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash, status, revoked_at)
      SELECT gen_random_uuid(), organization_id, project_id, environment_id, 'old', 'zz' || substr(md5(random()::text), 1, 10), '\\x00'::bytea, 'revoked', $2 FROM api_keys WHERE organization_id = $1 LIMIT 1`, [t.organizationId, earlier]);
    await ownerQuery(t.organizationId, `INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash, status, revoke_at)
      SELECT gen_random_uuid(), organization_id, project_id, environment_id, 'rot', 'yy' || substr(md5(random()::text), 1, 10), '\\x00'::bytea, 'rotating', now() + interval '1 day' FROM api_keys WHERE organization_id = $1 AND status = 'active' LIMIT 1`, [t.organizationId]);
    const before = await keyRows(t.organizationId);
    expect(before.map((k) => k.status).sort()).toEqual(['active', 'revoked', 'rotating']);
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    const after = await keyRows(t.organizationId);
    expect(after.every((k) => k.status === 'revoked')).toBe(true);
    const oldRow = after.find((k) => k.id === before.find((b) => b.status === 'revoked')!.id)!;
    expect(new Date(oldRow.revoked_at).getTime()).toBe(earlier.getTime());
    const audit = (await auditRows(t.organizationId)).find((a) => a.action === 'org.deleted')!;
    expect(audit.data).toMatchObject({ api_keys: { keysRevoked: 2 }, invitationsRevoked: 0 });
  });

  it('another instance (own cache, injected clock) keeps a stale cached key only inside the documented TTL, then rejects', async () => {
    const { t, owner } = await setup();
    let now = Date.now();
    const other = new ApiKeyService(appDb, { now: () => now });
    await other.authenticate(`Bearer ${t.apiKey}`); // cached on the "other" instance
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    await other.authenticate(`Bearer ${t.apiKey}`); // stale but inside the documented window (30 s)
    now += KEY_CACHE_TTL_MS + 1;
    await expect(other.authenticate(`Bearer ${t.apiKey}`)).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('key cache invalidation is scoped to the deleted organization: a key of another tenant keeps working', async () => {
    const a = await setup();
    const b = await setup();
    expect((await ingest(a.t.apiKey)).status).toBe(202);
    expect((await ingest(b.t.apiKey)).status).toBe(202);
    expect((await del(a.t.organizationId, a.owner.session)).status).toBe(204);
    expect((await ingest(a.t.apiKey)).status).toBe(401);
    expect((await ingest(b.t.apiKey)).status).toBe(202);
    expect((await keyRows(b.t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect((await orgRow(b.t.organizationId)).deleted_at).toBeNull();
  });
});

describe('invitations, sessions, membership', () => {
  it('pending invitations are revoked (accept fails), accepted ones are untouched, and the audit counts them', async () => {
    const { t, owner } = await setup();
    const token = newOpaqueToken();
    const invitee = await createUser();
    const inviteeSession = await createSession(invitee.id);
    const pending = await insertInvitation(t.organizationId, owner.id, invitee.email, 'viewer', { tokenHash: hashToken(token) });
    const acceptedId = await insertInvitation(t.organizationId, owner.id, 'done@example.test', 'viewer');
    await ownerQuery(t.organizationId, 'UPDATE invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1', [acceptedId, owner.id]);
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    const rows = await invRows(t.organizationId);
    expect(rows.find((r) => r.id === pending).revoked_at).not.toBeNull();
    expect(rows.find((r) => r.id === acceptedId).revoked_at).toBeNull();
    const accept = await api(app.url, 'POST', '/invitations/accept', { session: inviteeSession, body: { token } });
    expect(accept.status).toBe(410);
    expect(await roleOf(t.organizationId, invitee.id)).toBeNull();
    const audit = (await auditRows(t.organizationId)).find((a) => a.action === 'org.deleted')!;
    expect(audit.data).toMatchObject({ invitationsRevoked: 1 });
    expect(JSON.stringify(audit.data)).not.toContain(token);
  });

  it('members get 404 everywhere afterwards, organization lists omit it and every active-org pointer is cleared', async () => {
    const { t, owner } = await setup();
    const viewer = await actorIn(t.organizationId, 'viewer');
    await api(app.url, 'POST', `/orgs/${t.organizationId}/activate`, { session: viewer.session });
    expect(await lastOrg(viewer.session.sessionId)).toBe(t.organizationId);
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    expect(await lastOrg(viewer.session.sessionId)).toBeNull();
    for (const s of [owner.session, viewer.session]) {
      expect((await api(app.url, 'GET', `/orgs/${t.organizationId}`, { session: s })).status).toBe(404);
      expect((await api(app.url, 'GET', `/orgs/${t.organizationId}/projects`, { session: s })).status).toBe(404);
      const list = await api(app.url, 'GET', '/orgs', { session: s });
      expect(list.json.organizations.some((o: any) => o.id === t.organizationId)).toBe(false);
    }
  });

  it('a second delete is 404 (idempotent from the caller side) and writes no second audit row', async () => {
    const { t, owner } = await setup();
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    expect((await del(t.organizationId, owner.session)).status).toBe(404);
    expect((await auditRows(t.organizationId)).filter((a) => a.action === 'org.deleted')).toHaveLength(1);
  });
});

describe('authorization, tenant isolation, atomicity', () => {
  it('only the owner can delete: viewer, engineer and admin get 403 and nothing changes; anonymous 401; CSRF required', async () => {
    const { t } = await setup();
    for (const role of ['viewer', 'engineer', 'admin'] as const) {
      const a = await actorIn(t.organizationId, role);
      expect((await del(t.organizationId, a.session)).status, role).toBe(403);
    }
    expect((await api(app.url, 'DELETE', `/orgs/${t.organizationId}`)).status).toBe(401);
    const owner = await actorIn(t.organizationId, 'owner');
    expect((await api(app.url, 'DELETE', `/orgs/${t.organizationId}`, { session: owner.session, csrf: false })).status).toBe(403);
    expect((await orgRow(t.organizationId)).deleted_at).toBeNull();
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect((await ingest(t.apiKey)).status).toBe(202);
  });

  it('cross-tenant: an owner of another organization cannot delete this one (404) and revokes nothing', async () => {
    const victim = await setup();
    const attacker = await setup();
    expect((await del(victim.t.organizationId, attacker.owner.session)).status).toBe(404);
    expect((await orgRow(victim.t.organizationId)).deleted_at).toBeNull();
    expect((await keyRows(victim.t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect((await ingest(victim.t.apiKey)).status).toBe(202);
  });

  it('atomic: a failing participant rolls the WHOLE deletion back (org alive, keys active, invitation pending, no audit row)', async () => {
    const { t, owner } = await setup();
    const inv = await insertInvitation(t.organizationId, owner.id, 'rollback@example.test', 'viewer');
    const registry = app.app.get(OrgDeletionRegistry);
    registry.register({ name: 'zz_failing', revoke: async () => { throw new Error('participant failure'); } });
    try {
      expect((await del(t.organizationId, owner.session)).status).toBe(500);
    } finally { registry.unregister('zz_failing'); }
    expect((await orgRow(t.organizationId)).deleted_at).toBeNull();
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect((await invRows(t.organizationId)).find((r) => r.id === inv).revoked_at).toBeNull();
    expect((await auditRows(t.organizationId)).some((a) => a.action === 'org.deleted')).toBe(false);
    expect((await ingest(t.apiKey)).status).toBe(202);
    // and the retry without the failing participant succeeds
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
  });

  it('a failing post-commit step never fails the request and the deletion stays committed', async () => {
    const { t, owner } = await setup();
    const registry = app.app.get(OrgDeletionRegistry);
    registry.register({ name: 'zz_after', revoke: async () => ({}), afterCommit: () => { throw new Error('cache down'); } });
    try {
      expect((await del(t.organizationId, owner.session)).status).toBe(204);
    } finally { registry.unregister('zz_after'); }
    expect((await orgRow(t.organizationId)).deleted_at).not.toBeNull();
  });

  it('RLS keeps the revocation statement inside the tenant: as nexus_app under organization A another tenant key row is invisible to UPDATE', async () => {
    const { t } = await setup();
    const other = await setup();
    // As nexus_app under tenant context A, a revoke of B's key id affects zero rows (RLS), proving the participant cannot cross tenants.
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("select set_config('app.org_id', $1, true)", [t.organizationId]);
      const r = await c.query("UPDATE api_keys SET status = 'revoked', revoked_at = now() WHERE id = $1", [other.t.apiKeyId]);
      expect(r.rowCount).toBe(0);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    expect((await keyRows(other.t.organizationId)).every((k) => k.status === 'active')).toBe(true);
  });

  it('creating a key or inviting after deletion is impossible for former members (404)', async () => {
    const { t, owner } = await setup();
    const admin = await actorIn(t.organizationId, 'admin');
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    expect((await api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${t.projectId}/api-keys`, { session: admin.session, body: { name: 'late', environment: 'production' } })).status).toBe(404);
    expect((await api(app.url, 'POST', `/orgs/${t.organizationId}/invitations`, { session: admin.session, body: { email: 'late@example.test', role: 'viewer' } })).status).toBe(404);
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'revoked')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Review hardening (independent review of 3.0b): races with the deletion, fail-closed composition, audit atomicity.
// Concurrency is made deterministic with an owner-side transaction that HOLDS the organization (or member) row lock exactly like an
// in-flight deletion does, so the request under test provably waits and then sees the committed outcome.
// ---------------------------------------------------------------------------------------------------------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withHeldRowLock<T>(orgId: string, lockSql: string, params: unknown[], during: () => Promise<T>, finish: string, finishParams: unknown[]): Promise<T> {
  const c = await pools.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    await c.query(lockSql, params);
    const pending = during(); // the request under test; it must block on the held lock
    const raced = await Promise.race([pending.then(() => 'done'), sleep(400).then(() => 'blocked')]);
    expect(raced).toBe('blocked');
    await c.query(finish, finishParams);
    await c.query('COMMIT');
    return await pending;
  } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
}

describe('review hardening: races and composition', () => {
  it('lookup check is independent of key status: an ACTIVE key whose organization is soft-deleted is refused (fresh and cached)', async () => {
    const { t } = await setup();
    expect((await ingest(t.apiKey)).status).toBe(202); // cached as live
    await ownerQuery(t.organizationId, 'UPDATE organizations SET deleted_at = now() WHERE id = $1', [t.organizationId]);
    const fresh = new ApiKeyService(appDb, { now: () => Date.now() });
    await expect(fresh.authenticate(`Bearer ${t.apiKey}`)).rejects.toMatchObject({ httpStatus: 401 });
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'active')).toBe(true); // proves the refusal came from deleted_at alone
  });

  it('stale-cache race: a lookup already in flight when the deletion invalidates the cache cannot re-cache a live entry', async () => {
    const { t } = await setup();
    let gate!: () => void;
    const held = new Promise<void>((r) => { gate = r; });
    let inFlight = false;
    // Wrap the DB so the FIRST tenant transaction of lookup() returns its (still "live") reads only after we release the gate.
    const proxied = new Proxy(appDb, { get(target, prop, recv) {
      if (prop === 'transaction') return async (...args: unknown[]) => { const r = await (target as any).transaction(...args); if (!inFlight) { inFlight = true; await held; } return r; };
      return Reflect.get(target, prop, recv);
    } }) as Db;
    const svc = new ApiKeyService(proxied, { now: () => Date.now() });
    const authenticating = svc.authenticate(`Bearer ${t.apiKey}`).then(() => 'accepted', () => 'rejected');
    await sleep(200); // the lookup has read "live" and is parked before remember()
    await ownerQuery(t.organizationId, 'UPDATE organizations SET deleted_at = now() WHERE id = $1', [t.organizationId]);
    svc.invalidateOrganization(t.organizationId); // what afterCommit does
    gate();
    expect(await authenticating).toBe('rejected');
    await expect(svc.authenticate(`Bearer ${t.apiKey}`)).rejects.toMatchObject({ httpStatus: 401 }); // and nothing live was cached
  });

  it('key creation racing the deletion cannot leave an ACTIVE key in the deleted organization (create waits for the org lock, then 404)', async () => {
    const { t } = await setup();
    const admin = await actorIn(t.organizationId, 'admin');
    const before = (await keyRows(t.organizationId)).length;
    const res = await withHeldRowLock(t.organizationId, 'SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [t.organizationId],
      () => api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${t.projectId}/api-keys`, { session: admin.session, body: { name: 'racy', environment: 'production' } }),
      'UPDATE organizations SET deleted_at = now() WHERE id = $1', [t.organizationId]);
    expect(res.status).toBe(404);
    expect((await keyRows(t.organizationId)).length).toBe(before); // nothing was inserted
  });

  it('invitation accept racing the deletion cannot create a membership in the deleted organization (accept waits, then 410)', async () => {
    const { t, owner } = await setup();
    const token = newOpaqueToken();
    const invitee = await createUser();
    const s = await createSession(invitee.id);
    await insertInvitation(t.organizationId, owner.id, invitee.email, 'viewer', { tokenHash: hashToken(token) });
    const res = await withHeldRowLock(t.organizationId, 'SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [t.organizationId],
      () => api(app.url, 'POST', '/invitations/accept', { session: s, body: { token } }),
      'UPDATE organizations SET deleted_at = now() WHERE id = $1', [t.organizationId]);
    expect(res.status).toBe(410);
    expect(await roleOf(t.organizationId, invitee.id)).toBeNull();
  });

  it('an owner demoted concurrently cannot still delete (role re-checked under the member lock): 403 and nothing changes', async () => {
    const { t } = await setup();
    const boss = await actorIn(t.organizationId, 'owner'); // keeps an owner so the demotion itself is legal
    const demoted = await actorIn(t.organizationId, 'owner');
    const res = await withHeldRowLock(t.organizationId, 'SELECT id FROM organization_members WHERE organization_id = $1 AND user_id = $2 FOR UPDATE', [t.organizationId, demoted.id],
      () => del(t.organizationId, demoted.session),
      "UPDATE organization_members SET role = 'admin' WHERE organization_id = $1 AND user_id = $2", [t.organizationId, demoted.id]);
    expect(res.status).toBe(403);
    expect((await orgRow(t.organizationId)).deleted_at).toBeNull();
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect(boss.id).toBeTruthy();
  });

  it('audit is part of the same transaction: when the audit insert fails the keys, invitations and organization are unchanged and afterCommit never ran', async () => {
    const { t, owner } = await setup();
    const inv = await insertInvitation(t.organizationId, owner.id, 'atomic@example.test', 'viewer');
    const fn = `audit_fail_${t.organizationId.replace(/-/g, '').slice(0, 12)}`;
    await pools.owner.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected audit failure'; END $$`);
    await pools.owner.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = 'org.deleted' AND NEW.organization_id = '${t.organizationId}') EXECUTE FUNCTION public.${fn}()`);
    const registry = app.app.get(OrgDeletionRegistry);
    let afterCommitRan = false;
    registry.register({ name: 'zz_spy', revoke: async () => ({}), afterCommit: () => { afterCommitRan = true; } });
    try {
      expect((await del(t.organizationId, owner.session)).status).toBe(500);
    } finally {
      registry.unregister('zz_spy');
      await pools.owner.query(`DROP TRIGGER IF EXISTS ${fn} ON audit_logs`);
      await pools.owner.query(`DROP FUNCTION IF EXISTS public.${fn}()`);
    }
    expect(afterCommitRan).toBe(false);
    expect((await orgRow(t.organizationId)).deleted_at).toBeNull();
    expect((await keyRows(t.organizationId)).every((k) => k.status === 'active')).toBe(true);
    expect((await invRows(t.organizationId)).find((r) => r.id === inv).revoked_at).toBeNull();
    expect((await ingest(t.apiKey)).status).toBe(202);
  });

  it('composition is fail-closed: duplicate registration throws, a missing required participant stops the deletion before any change', async () => {
    const registry = app.app.get(OrgDeletionRegistry);
    expect(() => registry.register({ name: 'api_keys', revoke: async () => ({}) })).toThrow(/already registered/);
    expect(() => registry.assertRegistered('api_keys', 'definitely_missing')).toThrow(/definitely_missing/);
    const { t, owner } = await setup();
    const keep = (registry as any).participants.get('api_keys');
    registry.unregister('api_keys');
    try {
      expect((await del(t.organizationId, owner.session)).status).toBe(500);
    } finally { registry.register(keep); }
    expect((await orgRow(t.organizationId)).deleted_at).toBeNull();
    expect((await ingest(t.apiKey)).status).toBe(202);
    expect((await del(t.organizationId, owner.session)).status).toBe(204); // wiring restored: works
  });

  it('rotating a key of a deleted organization is impossible for former members (404)', async () => {
    const { t, owner } = await setup();
    const admin = await actorIn(t.organizationId, 'admin');
    expect((await del(t.organizationId, owner.session)).status).toBe(204);
    const keyId = (await keyRows(t.organizationId))[0]!.id;
    expect((await api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${t.projectId}/api-keys/${keyId}/rotate`, { session: admin.session, body: {} })).status).toBe(404);
  });
});
