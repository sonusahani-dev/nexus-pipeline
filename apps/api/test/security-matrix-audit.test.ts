// Security matrix, part 2 (workstream F1): audit trail, append-only audit_logs, and startup safety (loadConfig).
// Real HTTP + PostgreSQL; the append-only checks run as nexus_app / nexus_worker (never only as owner).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, makeDb, requireEnv, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { api, bootApp, createUser, dbs, pools, sql, tenant, type Booted } from './helpers.js';
import { actorIn, auditRows } from './tenancy-support.js';
import { DEV_PROXY_SECRET, DEV_SESSION_SECRET, csrfFor, loadConfig } from '../src/modules/platform/index.js';
import { hashPassword } from '../src/modules/identity/index.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const actions = async (orgId: string, action?: string) => (await auditRows(orgId)).filter((r) => !action || r.action === action);
const authEvents = async (userId: string) => (await pools.owner.query('SELECT event, user_id, ip, user_agent, request_id, data FROM auth_events WHERE user_id = $1 ORDER BY occurred_at, id', [userId])).rows as Array<{ event: string; ip: string | null; data: Record<string, unknown> }>;

describe('audit rows exist for security-relevant actions', () => {
  it('auth_events: login success, login failure, logout and logout-all (no secrets)', async () => {
    const pw = 'correct horse battery staple';
    const u = await createUser({ passwordHash: await hashPassword(pw), password: pw });
    const login = (password: string) => fetch(`${app.url}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password }) });
    expect((await login('wrong password entirely')).status).toBe(401);
    const ok = await login(pw);
    expect(ok.status).toBe(200);
    const cookie = ok.headers.getSetCookie()[0]!.split(';')[0]!;
    const token = cookie.slice(cookie.indexOf('=') + 1);
    // The CSRF value is derived from the token; fetch it from /auth/me.
    const me = await fetch(`${app.url}/api/v1/auth/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    const meJson = (await me.json()) as { csrfToken?: string; csrf?: string };
    const csrf = meJson.csrfToken ?? meJson.csrf;
    const header = csrf ?? csrfFor(DEV_SESSION_SECRET, token);
    expect((await fetch(`${app.url}/api/v1/auth/logout`, { method: 'POST', headers: { cookie, 'x-nexus-csrf': header } })).status).toBe(204);
    const again = await login(pw);
    const cookie2 = again.headers.getSetCookie()[0]!.split(';')[0]!;
    const t2 = cookie2.slice(cookie2.indexOf('=') + 1);
    expect((await fetch(`${app.url}/api/v1/auth/logout-all`, { method: 'POST', headers: { cookie: cookie2, 'x-nexus-csrf': csrfFor(DEV_SESSION_SECRET, t2) } })).status).toBe(204);
    const ev = await authEvents(u.id);
    const names = ev.map((e) => e.event);
    for (const need of ['login_failure', 'login_success', 'logout', 'logout_all']) expect(names, need).toContain(need);
    expect(names.filter((n) => n === 'login_success')).toHaveLength(2);
    const text = JSON.stringify(ev);
    for (const secret of [pw, 'wrong password entirely', token, t2]) expect(text).not.toContain(secret);
    expect(ev.find((e) => e.event === 'login_success')!.ip).toBeTruthy();
    await pools.owner.query('DELETE FROM auth_throttle');
  });

  it('membership/role changes, member removal, project archive, API key create/revoke: one audit row each, naming the actor, free of secrets', async () => {
    const t = await tenant('audit');
    const id = t.organizationId;
    const owner = await actorIn(id, 'owner');
    const target = await actorIn(id, 'viewer');
    const gone = await actorIn(id, 'engineer');
    const call = (m: string, p: string, body?: unknown) => api(app.url, m, p, { session: owner.session, ...(body !== undefined ? { body } : {}) });

    expect((await call('PATCH', `/orgs/${id}/members/${target.id}`, { role: 'engineer' })).status).toBe(200);
    expect((await call('DELETE', `/orgs/${id}/members/${gone.id}`)).status).toBe(204);
    const created = await call('POST', `/orgs/${id}/projects/${t.projectId}/api-keys`, { name: 'audited', environment: 'production' });
    expect(created.status).toBe(201);
    expect((await call('POST', `/orgs/${id}/projects/${t.projectId}/api-keys/${created.json.id}/revoke`)).status).toBe(200);
    const proj = await call('POST', `/orgs/${id}/projects`, { name: 'To Archive', slug: `a-${uuidv7().slice(-8)}` });
    expect(proj.status).toBe(201);
    expect((await call('POST', `/orgs/${id}/projects/${proj.json.id}/archive`)).status).toBe(200);
    expect((await call('PATCH', `/orgs/${id}`, { name: 'Renamed Org' })).status).toBe(200);
    const inv = await call('POST', `/orgs/${id}/invitations`, { email: `i-${uuidv7().slice(-8)}@example.test`, role: 'viewer' });
    expect(inv.status).toBe(201);
    expect((await call('DELETE', `/orgs/${id}/invitations/${inv.json.id}`)).status).toBe(204);

    const expectOne = async (action: string, targetId: string) => {
      const rows = (await actions(id, action)).filter((r) => r.targetId === targetId);
      expect(rows, action).toHaveLength(1);
      expect(rows[0]!.actorId, `${action} actor`).toBe(owner.id);
      expect(rows[0]!.actorType).toBe('user');
      expect(rows[0]!.requestId, `${action} request id`).toBeTruthy();
      return rows[0]!;
    };
    expect((await expectOne('member.role_changed', target.id)).data).toMatchObject({ to: 'engineer' });
    await expectOne('member.removed', gone.id);
    await expectOne('api_key.created', created.json.id);
    await expectOne('api_key.revoked', created.json.id);
    await expectOne('project.archived', proj.json.id);
    await expectOne('org.updated', id);
    await expectOne('invitation.created', inv.json.id);
    await expectOne('invitation.revoked', inv.json.id);

    // no secrets anywhere in this organization's audit trail
    const all = JSON.stringify(await auditRows(id));
    expect(all).not.toContain(created.json.key);
    expect(all).not.toContain(t.apiKey);
    expect(all).not.toMatch(/nxs_[a-z]+_[A-Za-z0-9]{8,}_[A-Za-z0-9_-]{16,}/);

    // denied and failed attempts write no audit rows
    const before = (await auditRows(id)).length;
    const viewer = await actorIn(id, 'viewer');
    expect((await api(app.url, 'PATCH', `/orgs/${id}/members/${target.id}`, { session: viewer.session, body: { role: 'admin' } })).status).toBe(403);
    expect((await api(app.url, 'POST', `/orgs/${id}/projects/${t.projectId}/archive`, { session: viewer.session })).status).toBe(403);
    expect((await api(app.url, 'POST', `/orgs/${id}/projects/${t.projectId}/api-keys/${t.apiKeyId}/revoke`, { session: viewer.session })).status).toBe(403);
    expect((await auditRows(id)).length).toBe(before);

    // the audit log is readable by admin/owner through the API and by nobody lower
    const read = await api(app.url, 'GET', `/orgs/${id}/audit-logs?limit=100`, { session: owner.session });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.json)).toContain('project.archived');
    expect((await api(app.url, 'GET', `/orgs/${id}/audit-logs`, { session: viewer.session })).status).toBe(403);
    const eng = await actorIn(id, 'engineer');
    expect((await api(app.url, 'GET', `/orgs/${id}/audit-logs`, { session: eng.session })).status).toBe(403);
  });

  it('the audit log of one organization is never visible in another organization\'s API or rows (RLS)', async () => {
    const A = await tenant('auditA'); const B = await tenant('auditB');
    const ownerA = await actorIn(A.organizationId, 'owner');
    const ownerB = await actorIn(B.organizationId, 'owner');
    expect((await api(app.url, 'POST', `/orgs/${A.organizationId}/projects/${A.projectId}/archive`, { session: ownerA.session })).status).toBe(200);
    const readB = await api(app.url, 'GET', `/orgs/${B.organizationId}/audit-logs?limit=100`, { session: ownerB.session });
    expect(readB.status).toBe(200);
    expect(JSON.stringify(readB.json)).not.toContain(A.projectId);
    expect(JSON.stringify(readB.json)).not.toContain(ownerA.id);
    const app_ = createPool(requireEnv('DATABASE_URL_APP'), { max: 1 });
    try {
      const r = await withTenant(makeDb(app_), B.organizationId, async (tx: any) => tx.execute(sql`SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = ${A.organizationId}`));
      expect((r as any).rows[0].n).toBe(0);
    } finally { await app_.end(); }
  });
});

describe('audit_logs is append-only for the runtime roles (SECURITY.md 10)', () => {
  const rolePools = {
    nexus_app: createPool(requireEnv('DATABASE_URL_APP'), { max: 1 }),
    nexus_worker: createPool(requireEnv('DATABASE_URL_WORKER'), { max: 1 }),
  };
  afterAll(async () => { await Promise.all(Object.values(rolePools).map((p) => p.end())); });

  /** Runs one statement in a tenant-context transaction as the given role and returns the error (or null). */
  async function attempt(pool: (typeof rolePools)['nexus_app'], orgId: string, text: string, params: unknown[] = []): Promise<{ code?: string; message?: string; rowCount?: number | null } | null> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("select set_config('app.org_id', $1, true)", [orgId]);
      const r = await c.query(text, params);
      await c.query('ROLLBACK');
      return r.rowCount === null ? { rowCount: null } : { rowCount: r.rowCount };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      return { code: (e as { code?: string }).code, message: (e as Error).message };
    } finally { c.release(); }
  }

  for (const role of ['nexus_app', 'nexus_worker'] as const) {
    it(`${role}: connected role is the non-owner runtime role; INSERT works, UPDATE/DELETE/TRUNCATE are refused`, async () => {
      const t = await tenant('append');
      const pool = rolePools[role];
      const who = await pool.query('SELECT current_user AS u, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass');
      expect(who.rows[0]).toEqual({ u: role, bypass: false });
      const rowId = uuidv7();
      // seed a row through the owner (under tenant context) so UPDATE/DELETE have something to hit
      await withTenant(dbs.owner, t.organizationId, async (tx: any) => tx.execute(sql`INSERT INTO audit_logs (id, organization_id, actor_type, action) VALUES (${rowId}, ${t.organizationId}, 'system', 'test.seed')`));

      const ins = await attempt(pool, t.organizationId, `INSERT INTO audit_logs (id, organization_id, actor_type, action) VALUES ($1, $2, 'system', 'test.insert')`, [uuidv7(), t.organizationId]);
      expect(ins?.code).toBeUndefined();
      const upd = await attempt(pool, t.organizationId, `UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, [rowId]);
      expect(upd?.code, `UPDATE: ${upd?.message}`).toBe('42501');
      const updAll = await attempt(pool, t.organizationId, `UPDATE audit_logs SET data = '{}'::jsonb`);
      expect(updAll?.code).toBe('42501');
      const del = await attempt(pool, t.organizationId, `DELETE FROM audit_logs WHERE id = $1`, [rowId]);
      expect(del?.code, `DELETE: ${del?.message}`).toBe('42501');
      const delAll = await attempt(pool, t.organizationId, `DELETE FROM audit_logs`);
      expect(delAll?.code).toBe('42501');
      const trunc = await attempt(pool, t.organizationId, `TRUNCATE audit_logs`);
      expect(trunc?.code, `TRUNCATE: ${trunc?.message}`).toBe('42501');
      const reassign = await attempt(pool, t.organizationId, `UPDATE audit_logs SET organization_id = $2 WHERE id = $1`, [rowId, uuidv7()]);
      expect(reassign?.code).toBe('42501');
      // the seeded row is untouched
      const still = await withTenant(dbs.owner, t.organizationId, async (tx: any) => tx.execute(sql`SELECT action FROM audit_logs WHERE id = ${rowId}`));
      expect((still as any).rows[0].action).toBe('test.seed');
    });

    it(`${role}: cannot insert an audit row for ANOTHER organization than the tenant context`, async () => {
      const A = await tenant('appendA'); const B = await tenant('appendB');
      const r = await attempt(rolePools[role], A.organizationId, `INSERT INTO audit_logs (id, organization_id, actor_type, action) VALUES ($1, $2, 'system', 'test.cross')`, [uuidv7(), B.organizationId]);
      expect(r?.code).toBeDefined();
    });

    it(`${role}: auth_events is append-only too (no UPDATE/DELETE/TRUNCATE)`, async () => {
      const u = await createUser();
      const c = await rolePools[role].connect();
      try {
        const run = async (text: string): Promise<string | undefined> => { try { await c.query(text); return undefined; } catch (e) { return (e as { code?: string }).code; } };
        const evId = uuidv7();
        await pools.owner.query(`INSERT INTO auth_events (id, user_id, event) VALUES ($1,$2,'test_seed')`, [evId, u.id]);
        expect(await run(`UPDATE auth_events SET event = 'x' WHERE id = '${evId}'`)).toBe('42501');
        expect(await run(`DELETE FROM auth_events WHERE id = '${evId}'`)).toBe('42501');
        expect(await run(`TRUNCATE auth_events`)).toBe('42501');
      } finally { c.release(); }
    });
  }

  it('even the table owner is blocked by the immutability triggers (defense in depth)', async () => {
    const t = await tenant('appendOwner');
    const rowId = uuidv7();
    const run = async (text: string): Promise<string | undefined> => {
      const c = await pools.owner.connect();
      try { await c.query('BEGIN'); await c.query("select set_config('app.org_id', $1, true)", [t.organizationId]); await c.query(text); await c.query('ROLLBACK'); return undefined; }
      catch (e) { await c.query('ROLLBACK').catch(() => undefined); return (e as { code?: string; message: string }).message; } finally { c.release(); }
    };
    await withTenant(dbs.owner, t.organizationId, async (tx: any) => tx.execute(sql`INSERT INTO audit_logs (id, organization_id, actor_type, action) VALUES (${rowId}, ${t.organizationId}, 'system', 'test.seed')`));
    expect(await run(`UPDATE audit_logs SET action = 'x' WHERE id = '${rowId}'`)).toContain('append-only');
    expect(await run(`DELETE FROM audit_logs WHERE id = '${rowId}'`)).toContain('append-only');
    expect(await run(`TRUNCATE audit_logs`)).toContain('append-only');
  });
});

describe('startup safety: loadConfig refuses unsafe production configuration', () => {
  const base = { DATABASE_URL_APP: 'postgres://x', NEXUS_SESSION_SECRET: 'x'.repeat(48), NEXUS_PROXY_SECRET: 'p'.repeat(48), NEXUS_WEB_ORIGIN: 'https://app.example.com' };
  const prod = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...base, NODE_ENV: 'production', ...over }) as NodeJS.ProcessEnv;

  it('a valid production configuration loads with secure cookies and the https origin', () => {
    const c = loadConfig(prod());
    expect(c).toMatchObject({ nodeEnv: 'production', secureCookies: true, webOrigin: 'https://app.example.com' });
    expect(loadConfig(prod({ NEXUS_WEB_ORIGIN: 'https://app.example.com///' })).webOrigin).toBe('https://app.example.com');
  });

  it('NODE_ENV=production with NEXUS_DEV_NO_AUTH set (any value, even empty or "false") is a startup error', () => {
    for (const v of ['1', 'true', 'false', '0', '', 'yes']) expect(() => loadConfig(prod({ NEXUS_DEV_NO_AUTH: v })), JSON.stringify(v)).toThrow(/NEXUS_DEV_NO_AUTH/);
  });

  it('in development the legacy flag is ignored and never changes the config (no auth bypass exists)', () => {
    const dev = loadConfig({ DATABASE_URL_APP: 'postgres://x', NEXUS_DEV_NO_AUTH: '1' } as NodeJS.ProcessEnv);
    expect(dev.secureCookies).toBe(false);
    expect(Object.keys(dev).join(',')).not.toMatch(/auth/i);
  });

  it('missing, empty, short (< 32) and default NEXUS_SESSION_SECRET are refused in production', () => {
    for (const secret of [undefined, '', 'short', 'x'.repeat(31), DEV_SESSION_SECRET]) {
      expect(() => loadConfig(prod({ NEXUS_SESSION_SECRET: secret })), JSON.stringify(secret)).toThrow(/NEXUS_SESSION_SECRET/);
    }
    expect(() => loadConfig(prod({ NEXUS_SESSION_SECRET: 'x'.repeat(32) }))).not.toThrow();
    // development may use the documented dev default
    expect(loadConfig({ DATABASE_URL_APP: 'postgres://x' } as NodeJS.ProcessEnv).sessionSecret).toBe(DEV_SESSION_SECRET);
  });

  it('missing, empty, short (< 32) and default NEXUS_PROXY_SECRET are refused in production; development uses the documented default', () => {
    for (const secret of [undefined, '', 'short', 'p'.repeat(31), DEV_PROXY_SECRET]) {
      expect(() => loadConfig(prod({ NEXUS_PROXY_SECRET: secret })), JSON.stringify(secret)).toThrow(/NEXUS_PROXY_SECRET/);
    }
    expect(loadConfig(prod({ NEXUS_PROXY_SECRET: 'p'.repeat(32) })).proxySecret).toBe('p'.repeat(32));
    expect(loadConfig({ DATABASE_URL_APP: 'postgres://x' } as NodeJS.ProcessEnv).proxySecret).toBe(DEV_PROXY_SECRET);
  });

  it('NEXUS_TRUST_PROXY must be an integer between 0 and 5 (default 0)', () => {
    expect(loadConfig(prod()).trustProxyHops).toBe(0);
    for (const v of ['0', '1', '5']) expect(loadConfig(prod({ NEXUS_TRUST_PROXY: v })).trustProxyHops).toBe(Number(v));
    for (const v of ['-1', '6', '1.5', 'abc', 'true', '1e1', '99']) expect(() => loadConfig(prod({ NEXUS_TRUST_PROXY: v })), v).toThrow(/NEXUS_TRUST_PROXY/);
    expect(() => loadConfig({ DATABASE_URL_APP: 'postgres://x', NEXUS_TRUST_PROXY: '9' } as NodeJS.ProcessEnv)).toThrow(/NEXUS_TRUST_PROXY/); // validated in development too
  });

  it('a non-https (or missing, which defaults to http://localhost) web origin is refused in production', () => {
    for (const origin of ['http://app.example.com', 'http://localhost:3000', 'ftp://app.example.com', 'app.example.com', '//app.example.com', undefined]) {
      expect(() => loadConfig(prod({ NEXUS_WEB_ORIGIN: origin })), String(origin)).toThrow(/https/);
    }
  });

  it('the dev example secret shipped in .env.example would be rejected or flagged (no default secret can reach production)', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const text = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    const m = /^NEXUS_SESSION_SECRET=(.*)$/m.exec(text);
    if (m && m[1]!.trim()) expect(() => loadConfig(prod({ NEXUS_SESSION_SECRET: m[1]!.trim() })), `.env.example secret ${m[1]}`).toThrow(/NEXUS_SESSION_SECRET/);
  });

  it('the Nest application itself refuses to boot with NODE_ENV=production and NEXUS_DEV_NO_AUTH set', async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { NODE_ENV: 'production', NEXUS_DEV_NO_AUTH: '1', NEXUS_SESSION_SECRET: 'x'.repeat(48), NEXUS_WEB_ORIGIN: 'https://app.example.com' });
      await expect(bootApp()).rejects.toThrow(/NEXUS_DEV_NO_AUTH/);
      delete process.env.NEXUS_DEV_NO_AUTH;
      process.env.NEXUS_SESSION_SECRET = 'short';
      await expect(bootApp()).rejects.toThrow(/NEXUS_SESSION_SECRET/);
      process.env.NEXUS_SESSION_SECRET = 'x'.repeat(48);
      delete process.env.NEXUS_PROXY_SECRET;
      await expect(bootApp()).rejects.toThrow(/NEXUS_PROXY_SECRET/);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
