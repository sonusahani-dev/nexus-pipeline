// Security matrix (workstream F1): a GENERATED authorization matrix over every route of the booted app.
//   route x { anonymous, non-member, viewer, engineer, admin, owner } x { own org, other org }, plus cross-tenant path-parameter
//   combinations, privilege escalation, session expiry on every authenticated route and credential confusion.
// The route list below is hand-maintained but VERIFIED against the routes the running Nest/Express app registers (and against the
// guard/permission metadata of each handler), so a new route without a matrix entry fails `route table is complete`.
// Already covered elsewhere and deliberately NOT repeated here (names of the existing tests):
//   - invitation expiry / replay / wrong user / race ........... tenancy-invitations.test.ts (invitation abuse matrix)
//   - API-key revocation -> ingestion 401 (+ other instances) ... catalog-api-keys.test.ts (revocation: ...), ingest-safety.test.ts (authentication comes first)
//   - rate limits, quotas, queue overload, 429/503 headers ...... ingest-safety.test.ts
//   - idempotency cleanup vs concurrent ingestion ............... idempotency-retention.test.ts (CONCURRENT INGESTION)
//   - login throttling, session idle/absolute expiry on /auth/me . identity.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiscoveryService, ModulesContainer } from '@nestjs/core';
// Nest's metadata keys (@nestjs/common/constants is not exported for typing): PATH_METADATA = 'path', METHOD_METADATA = 'method'.
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
import { can, ROLES, ROLE_PERMISSIONS, uuidv7, type Permission, type Role } from '@nexus/shared';
import { api, bootApp, createSession, createUser, dbs, event, inboxRows, pools, post, tenant, type Booted, type SeededTenant, type TestSession } from './helpers.js';
import { actorIn, addMember } from './tenancy-support.js';
import { AuthGuard, OrgGuard, PERMISSION_KEY } from '../src/modules/platform/index.js';
import { processIngestRequest, TelemetryService } from '../src/modules/telemetry/index.js';
import { ErrorGroupingService } from '../src/modules/errors/index.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

type Actor = Awaited<ReturnType<typeof actorIn>>;

// ------------------------------------------------------------------------------------------------ the route table
import { PHASE3_ROUTES, org, type Kind, type Route } from './matrix-routes/index.js';
const ROUTES: Route[] = [
  // public (no session): authentication entry points and health
  ...['register', 'verify-email', 'resend-verification', 'login', 'forgot-password', 'reset-password'].map((x): Route => ({ m: 'POST', p: `/auth/${x}`, kind: 'public' })),
  { m: 'GET', p: '/health/live', kind: 'public' }, { m: 'GET', p: '/health/ready', kind: 'public' }, { m: 'GET', p: '/health/ingest', kind: 'public' },
  // credential-scoped (API key, not a session)
  { m: 'POST', p: '/ingest/events', kind: 'credential' },
  // session only (user-level)
  { m: 'POST', p: '/auth/logout', kind: 'authed' }, { m: 'POST', p: '/auth/logout-all', kind: 'authed' }, { m: 'GET', p: '/auth/me', kind: 'authed' },
  { m: 'GET', p: '/auth/sessions', kind: 'authed' }, { m: 'DELETE', p: '/auth/sessions/:id', kind: 'authed' }, { m: 'POST', p: '/auth/change-password', kind: 'authed' },
  { m: 'GET', p: '/orgs', kind: 'authed' }, { m: 'POST', p: '/orgs', kind: 'authed' }, { m: 'POST', p: '/invitations/accept', kind: 'authed' },
  // organization scoped: session + membership + permission (SECURITY.md 4)
  org('GET', '/orgs/:orgId', 'org.read'), org('PATCH', '/orgs/:orgId', 'org.settings.update'), org('DELETE', '/orgs/:orgId', 'org.delete'),
  org('POST', '/orgs/:orgId/activate', 'org.read'), org('POST', '/orgs/:orgId/leave', 'org.read'),
  org('GET', '/orgs/:orgId/members', 'member.read'), org('PATCH', '/orgs/:orgId/members/:userId', 'member.role.update'), org('DELETE', '/orgs/:orgId/members/:userId', 'member.remove'),
  org('POST', '/orgs/:orgId/ownership-transfer', 'org.ownership.transfer'),
  org('POST', '/orgs/:orgId/invitations', 'member.invite'), org('GET', '/orgs/:orgId/invitations', 'member.invite'), org('DELETE', '/orgs/:orgId/invitations/:id', 'member.invite'),
  org('GET', '/orgs/:orgId/audit-logs', 'audit.read'),
  org('GET', '/orgs/:orgId/projects', 'project.read'), org('POST', '/orgs/:orgId/projects', 'project.manage'), org('GET', '/orgs/:orgId/projects/:projectId', 'project.read'),
  org('PATCH', '/orgs/:orgId/projects/:projectId', 'project.manage'), org('POST', '/orgs/:orgId/projects/:projectId/archive', 'project.manage'),
  org('GET', '/orgs/:orgId/projects/:projectId/api-keys', 'apikey.read'), org('POST', '/orgs/:orgId/projects/:projectId/api-keys', 'apikey.create'),
  org('POST', '/orgs/:orgId/projects/:projectId/api-keys/:keyId/revoke', 'apikey.revoke'), org('POST', '/orgs/:orgId/projects/:projectId/api-keys/:keyId/rotate', 'apikey.create'),
  org('GET', '/orgs/:orgId/errors', 'error.read'), org('GET', '/orgs/:orgId/errors/:id', 'error.read'),
  // Phase 3 (one file per feature in ./matrix-routes)
  ...PHASE3_ROUTES,
];
const ORG_ROUTES = ROUTES.filter((r) => r.kind === 'org');
const SESSION_ROUTES = ROUTES.filter((r) => r.kind === 'org' || r.kind === 'authed');
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const key = (r: { m: string; p: string }) => `${r.m} ${r.p}`;
const isDeleteOrg = (r: Route) => r.m === 'DELETE' && r.p === '/orgs/:orgId';

// ------------------------------------------------------------------------------------------------ helpers
interface Ids { orgId: string; projectId?: string; keyId?: string; userId?: string; id?: string }
const fill = (p: string, ids: Ids): string => p.replace(/:(\w+)/g, (_m, k: string) => (ids as unknown as Record<string, string | undefined>)[k] ?? uuidv7());
const bodyFor = (r: Route): unknown => (UNSAFE.has(r.m) && r.m !== 'DELETE' ? {} : undefined);
const call = (r: Route, ids: Ids, session?: TestSession, extra: { csrf?: boolean | string; headers?: Record<string, string>; origin?: string } = {}) =>
  api(app.url, r.m, fill(r.p, ids), { ...(session ? { session } : {}), ...(bodyFor(r) !== undefined ? { body: bodyFor(r) } : {}), ...extra });
const plainUser = async (): Promise<Actor> => { const u = await createUser(); return { ...u, session: await createSession(u.id) }; };

/** Two organizations, each with a project + key, so path-parameter combinations can mix real ids of both. */
async function twoOrgs(): Promise<{ A: SeededTenant; B: SeededTenant }> { return { A: await tenant('secA'), B: await tenant('secB') }; }

let matrixCells = 0;

describe('route table is complete (a new route without a matrix entry fails here)', () => {
  /** What the running application registered, straight from the Express router. */
  const registered = (): string[] => {
    const router = (app.app.getHttpAdapter().getInstance() as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } }).router;
    const out: string[] = [];
    for (const layer of router.stack) {
      if (!layer.route) continue;
      for (const method of Object.keys(layer.route.methods)) {
        if (method === 'head' || method === 'options' || method === '_all') continue;
        out.push(`${method.toUpperCase()} ${layer.route.path.replace(/^\/api\/v1/, '')}`);
      }
    }
    return out.sort();
  };

  it('every registered route has exactly one entry and every entry is registered', () => {
    const reg = registered();
    expect(reg.length).toBeGreaterThan(30);
    expect(new Set(reg).size).toBe(reg.length);
    expect(ROUTES.map(key).sort()).toEqual(reg);
  });

  it('the guard and permission metadata of every handler agrees with the table (kind and permission)', () => {
    const found = new Map<string, { kind: Kind; perm?: Permission }>();
    const methodName = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
    for (const w of new DiscoveryService(app.app.get(ModulesContainer)).getControllers()) {
      const cls = w.metatype as unknown as (new (...a: never[]) => unknown) | null;
      if (!cls) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, cls) ?? '');
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        const fn = (cls.prototype as Record<string, unknown>)[name];
        if (typeof fn !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, fn) as number | undefined;
        if (method === undefined) continue;
        const sub = String(Reflect.getMetadata(PATH_METADATA, fn) ?? '');
        const path = '/' + [base, sub].filter((x) => x && x !== '/').join('/').replace(/^\/+/, '');
        const guards = [...((Reflect.getMetadata('__guards__', cls) as unknown[]) ?? []), ...((Reflect.getMetadata('__guards__', fn) as unknown[]) ?? [])];
        const perm = (Reflect.getMetadata(PERMISSION_KEY, fn) ?? Reflect.getMetadata(PERMISSION_KEY, cls)) as Permission | undefined;
        const kind: Kind = guards.includes(OrgGuard) ? 'org' : guards.includes(AuthGuard) ? 'authed' : 'public'; // credential routes carry no guard
        found.set(`${methodName[method]} ${path}`, { kind, ...(perm ? { perm } : {}) });
      }
    }
    expect(found.size).toBe(ROUTES.length);
    for (const r of ROUTES) {
      const f = found.get(key(r));
      expect(f, `${key(r)} not found in controller metadata`).toBeDefined();
      if (r.kind === 'org') { expect(f!.kind, key(r)).toBe('org'); expect(f!.perm, key(r)).toBe(r.perm); }
      else if (r.kind === 'authed') expect(f!.kind, key(r)).toBe('authed');
      else expect(f!.kind, `${key(r)} must carry no session guard`).toBe('public');
    }
  });

  it('every org-scoped route has a permission and the :orgId parameter; ROLE_PERMISSIONS is strictly nested', () => {
    for (const r of ORG_ROUTES) { expect(r.perm, key(r)).toBeDefined(); expect(r.p.startsWith('/orgs/:orgId')).toBe(true); }
    const sizes = ROLES.map((x) => ROLE_PERMISSIONS[x].size);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
    for (let i = 1; i < ROLES.length; i++) for (const p of ROLE_PERMISSIONS[ROLES[i - 1]!]) expect(ROLE_PERMISSIONS[ROLES[i]!].has(p)).toBe(true);
  });

  // The SECURITY.md <-> ROLE_PERMISSIONS consistency check lives in rbac-matrix.test.ts (it PARSES section 4.1; the former hard-coded copy was removed).
});

describe('generated authorization matrix: route x role x own/other org', () => {
  for (const r of ORG_ROUTES) {
    it(`${key(r)} (${r.perm})`, async () => {
      const shared = await twoOrgs();
      const decoy = await actorIn(shared.A.organizationId, 'viewer'); // a real member id of org A for cross-org attempts
      const realA: Ids = { orgId: shared.A.organizationId, projectId: shared.A.projectId, keyId: shared.A.apiKeyId, userId: decoy.id };

      // anonymous -> 401 (also without CSRF: authentication is checked before anything else)
      const anon = await call(r, realA);
      expect(anon.status, `${key(r)} anonymous`).toBe(401);
      expect(anon.json.code).toBe('unauthorized');
      expect(JSON.stringify(anon.json)).not.toContain(shared.A.organizationId);
      expect(anon.headers.get('www-authenticate')).toBeTruthy();
      matrixCells++;

      // authenticated user with no membership anywhere -> 404, indistinguishable from a missing org
      const stranger = await plainUser();
      const ns = await call(r, realA, stranger.session);
      expect(ns.status, `${key(r)} non-member`).toBe(404);
      expect(ns.json.code).toBe('not_found');
      const missing = await call(r, { ...realA, orgId: uuidv7() }, stranger.session);
      expect(missing.status, `${key(r)} unknown org`).toBe(404);
      expect(missing.json).toMatchObject({ code: 'not_found', status: 404 });
      expect(ns.json.detail).toBe(missing.json.detail);
      matrixCells += 2;

      // member of ANOTHER org (every role) addressing org A with real ids of A -> 404, never 403 (no existence/role oracle)
      for (const role of ROLES) {
        const o = await actorIn(shared.B.organizationId, role);
        const res = await call(r, realA, o.session);
        expect(res.status, `${key(r)} ${role}-of-B on A`).toBe(404);
        expect(res.json.code).toBe('not_found');
        matrixCells++;
      }

      // own org: allowed roles pass authorization, the others get 403 forbidden. DELETE /orgs/:orgId destroys the org for the
      // allowed role, so every cell of that route gets a fresh one. Ids are random (404 from the handler is fine: it passed authz).
      for (const role of ROLES) {
        const orgId = isDeleteOrg(r) ? (await tenant('secDel')).organizationId : shared.A.organizationId;
        const o = await actorIn(orgId, role);
        const res = await call(r, { orgId }, o.session);
        matrixCells++;
        if (can(role, r.perm!)) {
          expect([401, 403], `${key(r)} ${role} must be allowed (got ${res.status} ${JSON.stringify(res.json)})`).not.toContain(res.status);
          expect(res.status, `${key(r)} ${role}`).toBeLessThan(500);
        } else {
          expect(res.status, `${key(r)} ${role} must be denied`).toBe(403);
          expect(res.json.code).toBe('forbidden');
        }
      }
    }, 120_000);
  }

  it('matrix size', () => {
    expect(matrixCells).toBeGreaterThanOrEqual(ORG_ROUTES.length * 11);
    console.log(`security matrix: ${ORG_ROUTES.length} org-scoped routes, ${matrixCells} generated cells`);
  });
});

describe('every session route', () => {
  it('anonymous -> 401 for every session-only and org-scoped route; no tenant data in the response', async () => {
    const t = await tenant('anon');
    for (const r of SESSION_ROUTES) {
      const res = await call(r, { orgId: t.organizationId, projectId: t.projectId, keyId: t.apiKeyId });
      expect(res.status, key(r)).toBe(401);
      expect(JSON.stringify(res.json)).not.toContain(t.organizationId);
    }
    expect((await api(app.url, 'GET', '/health/live')).status).toBe(200);
  });

  it('garbage, malformed, wrong-name and misplaced credentials are all 401 (also for GET /orgs/:id/errors)', async () => {
    const t = await tenant('anon2');
    const owner = await actorIn(t.organizationId, 'owner');
    const token = owner.session.token;
    const errors = `/orgs/${t.organizationId}/errors`;
    const attempts: Array<[string, Record<string, string>, string]> = [
      ['garbage cookie', { cookie: 'nexus_session=not-a-real-token' }, errors],
      ['empty cookie', { cookie: 'nexus_session=' }, errors],
      ['malformed cookie header', { cookie: ';;;==nexus_session' }, errors],
      ['wrong cookie name', { cookie: `session=${token}` }, errors],
      ['__Host- name in development', { cookie: `__Host-nexus_session=${token}` }, errors],
      ['token as Bearer', { authorization: `Bearer ${token}` }, errors],
      ['token as header', { 'x-nexus-session': token }, errors],
      ['token in query string', {}, `${errors}?nexus_session=${token}&token=${token}`],
      ['CSRF value alone', { 'x-nexus-csrf': owner.session.csrf }, errors],
      ['truncated token', { cookie: `nexus_session=${token.slice(0, -2)}` }, errors],
      ['token with trailing junk', { cookie: `nexus_session=${token}x` }, errors],
      ['sql-ish cookie', { cookie: "nexus_session=' OR 1=1 --" }, errors],
    ];
    for (const [label, headers, path] of attempts) {
      const res = await fetch(`${app.url}/api/v1${path}`, { headers: { accept: 'application/json', ...headers } });
      expect(res.status, label).toBe(401);
      expect(await res.text(), label).not.toContain(t.projectId);
    }
    expect((await api(app.url, 'GET', errors, { session: owner.session })).status).toBe(200); // control
  });

  it('HEAD, OPTIONS and unregistered methods never return tenant data without a session', async () => {
    const t = await tenant('anon3');
    for (const path of [`/orgs/${t.organizationId}/errors`, `/orgs/${t.organizationId}/projects`, `/orgs/${t.organizationId}/members`, '/orgs']) {
      for (const method of ['HEAD', 'OPTIONS', 'PUT']) {
        const res = await fetch(`${app.url}/api/v1${path}`, { method });
        expect(res.status, `${method} ${path}`).not.toBe(500);
        if (method !== 'OPTIONS') expect([200, 204], `${method} ${path} -> ${res.status}`).not.toContain(res.status);
        expect((await res.text()).includes(t.projectId)).toBe(false);
      }
    }
  });

  it('every state-changing session route requires the CSRF header and an allowed Origin, even for an authorized owner', async () => {
    const { A } = await twoOrgs();
    const owner = await actorIn(A.organizationId, 'owner');
    const other = await createSession(owner.id);
    for (const r of SESSION_ROUTES.filter((x) => UNSAFE.has(x.m))) {
      const ids: Ids = { orgId: A.organizationId, projectId: A.projectId, keyId: A.apiKeyId };
      const none = await call(r, ids, owner.session, { csrf: false });
      expect(none.status, `${key(r)} no csrf`).toBe(403);
      expect(none.json.code).toBe('csrf_failed');
      expect((await call(r, ids, owner.session, { csrf: 'x'.repeat(43) })).status, `${key(r)} wrong csrf`).toBe(403);
      expect((await call(r, ids, owner.session, { csrf: other.csrf })).status, `${key(r)} csrf of another session`).toBe(403);
      expect((await call(r, ids, owner.session, { origin: 'https://evil.example' })).status, `${key(r)} foreign origin`).toBe(403);
    }
  });

  it('expired (idle), expired (absolute), revoked sessions and disabled users get 401 on EVERY session route', async () => {
    const { A } = await twoOrgs();
    const idle = await actorIn(A.organizationId, 'owner'); const absolute = await actorIn(A.organizationId, 'owner');
    const revoked = await actorIn(A.organizationId, 'owner'); const disabled = await actorIn(A.organizationId, 'owner'); const control = await actorIn(A.organizationId, 'owner');
    await pools.owner.query(`UPDATE user_sessions SET idle_expires_at = now() - interval '1 minute' WHERE id = $1`, [idle.session.sessionId]);
    await pools.owner.query(`UPDATE user_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [absolute.session.sessionId]);
    await pools.owner.query(`UPDATE user_sessions SET revoked_at = now() WHERE id = $1`, [revoked.session.sessionId]);
    await pools.owner.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [disabled.id]);
    let n = 0;
    for (const r of SESSION_ROUTES) {
      const ids: Ids = { orgId: A.organizationId, projectId: A.projectId, keyId: A.apiKeyId };
      for (const [label, who] of [['idle', idle], ['absolute', absolute], ['revoked', revoked], ['disabled', disabled]] as const) {
        const res = await call(r, ids, who.session);
        expect(res.status, `${key(r)} ${label}`).toBe(401);
        expect(res.json.code).toBe('unauthorized');
        n++;
      }
    }
    expect(n).toBe(SESSION_ROUTES.length * 4);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/projects`, { session: control.session })).status).toBe(200);
  });

  it('logout and logout-all invalidate the session server-side for organization routes afterwards', async () => {
    const { A } = await twoOrgs();
    const u = await actorIn(A.organizationId, 'admin');
    const second = await createSession(u.id);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/members`, { session: u.session })).status).toBe(200);
    expect((await api(app.url, 'POST', '/auth/logout', { session: u.session })).status).toBe(204);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/members`, { session: u.session })).status).toBe(401);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/members`, { session: second })).status).toBe(200);
    expect((await api(app.url, 'POST', '/auth/logout-all', { session: second })).status).toBe(204);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/members`, { session: second })).status).toBe(401);
  });
});

describe('credential confusion', () => {
  it('ingestion refuses sessions, missing and garbage keys; product routes refuse API keys', async () => {
    const t = await tenant('cred');
    const owner = await actorIn(t.organizationId, 'owner');
    expect((await post(app.url, {})).status).toBe(401);
    expect((await post(app.url, { key: 'nxk_garbage_garbage_garbage' })).status).toBe(401);
    expect((await post(app.url, { headers: { cookie: owner.session.cookie } })).status).toBe(401);
    expect((await post(app.url, { key: owner.session.token })).status).toBe(401);
    expect((await post(app.url, { key: t.apiKey })).status).toBe(202); // control
    for (const r of SESSION_ROUTES) {
      const res = await call(r, { orgId: t.organizationId, projectId: t.projectId, keyId: t.apiKeyId }, undefined, { headers: { authorization: `Bearer ${t.apiKey}`, cookie: `nexus_session=${t.apiKey}` } });
      expect(res.status, `${key(r)} with API key`).toBe(401);
    }
  });
});

describe('cross-tenant access through every path parameter combination', () => {
  const telemetry = new TelemetryService(new ErrorGroupingService());
  async function errorIn(t: SeededTenant): Promise<string> {
    const r = await post(app.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] } });
    expect(r.status).toBe(202);
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
    await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
    const viewer = await actorIn(t.organizationId, 'viewer');
    const list = await api(app.url, 'GET', `/orgs/${t.organizationId}/errors`, { session: viewer.session });
    expect(list.json.items.length).toBeGreaterThan(0);
    return list.json.items[0].id as string;
  }

  it('an owner of A cannot reach, read, change or enumerate ANY resource of B, whichever real ids are mixed', async () => {
    const { A, B } = await twoOrgs();
    const ownerA = await actorIn(A.organizationId, 'owner'); // the strongest role, to show roles do not cross orgs
    const ownerB = await actorIn(B.organizationId, 'owner');
    const victimB = await actorIn(B.organizationId, 'viewer');
    const errB = await errorIn(B);
    const inv = await api(app.url, 'POST', `/orgs/${B.organizationId}/invitations`, { session: ownerB.session, body: { email: `x-${uuidv7().slice(-8)}@example.test`, role: 'viewer' } });
    expect(inv.status).toBe(201);
    const invB = inv.json.id as string;
    const a = `/orgs/${A.organizationId}`;
    const b = `/orgs/${B.organizationId}`;
    const cases: Array<[string, string, unknown?]> = [
      // B's project / key ids under A's org path (every verb)
      ['GET', `${a}/projects/${B.projectId}`], ['PATCH', `${a}/projects/${B.projectId}`, { name: 'pwned' }], ['POST', `${a}/projects/${B.projectId}/archive`],
      ['GET', `${a}/projects/${B.projectId}/api-keys`], ['POST', `${a}/projects/${B.projectId}/api-keys`, { name: 'k', environment: 'production' }],
      ['POST', `${a}/projects/${B.projectId}/api-keys/${B.apiKeyId}/revoke`], ['POST', `${a}/projects/${B.projectId}/api-keys/${B.apiKeyId}/rotate`, {}],
      // A's project with B's key, B's project with A's key
      ['POST', `${a}/projects/${A.projectId}/api-keys/${B.apiKeyId}/revoke`], ['POST', `${a}/projects/${A.projectId}/api-keys/${B.apiKeyId}/rotate`, {}],
      ['POST', `${a}/projects/${B.projectId}/api-keys/${A.apiKeyId}/revoke`], ['POST', `${a}/projects/${B.projectId}/api-keys/${A.apiKeyId}/rotate`, {}],
      // errors, members, invitations of B under A's path
      ['GET', `${a}/errors/${errB}`],
      ['PATCH', `${a}/members/${victimB.id}`, { role: 'admin' }], ['DELETE', `${a}/members/${victimB.id}`],
      ['DELETE', `${a}/invitations/${invB}`],
      // B's org path (A's owner is not a member of B), with A's and B's ids
      ['GET', b], ['GET', `${b}/projects/${A.projectId}`], ['GET', `${b}/projects/${B.projectId}`],
      ['GET', `${b}/errors/${errB}`], ['GET', `${b}/members`], ['GET', `${b}/audit-logs`], ['GET', `${b}/invitations`],
      ['PATCH', `${b}/members/${victimB.id}`, { role: 'admin' }], ['DELETE', b],
      ['POST', `${b}/activate`], ['POST', `${b}/leave`], ['POST', `${b}/ownership-transfer`, { userId: ownerA.id }],
      ['POST', `${b}/invitations`, { email: 'a@example.test', role: 'admin' }],
    ];
    for (const [m, p, body] of cases) {
      const res = await api(app.url, m, p, { session: ownerA.session, ...(body !== undefined ? { body } : {}) });
      expect(res.status, `${m} ${p}`).toBe(404);
      expect(res.json.code).toBe('not_found');
    }
    const errsA = await api(app.url, 'GET', `${a}/errors`, { session: ownerA.session });
    expect(JSON.stringify(errsA.json)).not.toContain(errB);
    // nothing of B changed
    const projB = await api(app.url, 'GET', `${b}/projects/${B.projectId}`, { session: ownerB.session });
    expect(projB.json.archivedAt).toBeNull();
    expect(projB.json.name).not.toBe('pwned');
    expect((await post(app.url, { key: B.apiKey })).status).toBe(202);
    const members = await api(app.url, 'GET', `${b}/members`, { session: ownerB.session });
    expect(members.json.members.find((x: any) => x.userId === victimB.id)?.role).toBe('viewer');
    expect((await api(app.url, 'GET', `${b}/invitations`, { session: ownerB.session })).json.invitations.some((x: any) => x.id === invB && x.status === 'pending')).toBe(true);
    expect((await api(app.url, 'GET', b, { session: ownerB.session })).status).toBe(200);
  }, 120_000);

  it('a user who is a member of both orgs: authority in A never carries over to B resources', async () => {
    const { A, B } = await twoOrgs();
    const u = await actorIn(A.organizationId, 'owner');
    await addMember(B.organizationId, u.id, 'viewer');
    expect((await api(app.url, 'GET', `/orgs/${B.organizationId}/projects`, { session: u.session })).status).toBe(200);
    expect((await api(app.url, 'POST', `/orgs/${B.organizationId}/projects`, { session: u.session, body: { name: 'nope' } })).status).toBe(403);
    expect((await api(app.url, 'POST', `/orgs/${B.organizationId}/projects/${B.projectId}/api-keys/${B.apiKeyId}/revoke`, { session: u.session })).status).toBe(403);
    expect((await api(app.url, 'GET', `/orgs/${A.organizationId}/projects/${B.projectId}`, { session: u.session })).status).toBe(404);
    expect((await api(app.url, 'POST', `/orgs/${A.organizationId}/projects/${B.projectId}/archive`, { session: u.session })).status).toBe(404);
    expect((await post(app.url, { key: B.apiKey })).status).toBe(202);
  });

  it('identifier tricks on :orgId never reach another tenant; query/header/body org spoofing is ignored', async () => {
    const { A, B } = await twoOrgs();
    const ownerA = await actorIn(A.organizationId, 'owner');
    const bid = B.organizationId;
    const tricks = [bid.toUpperCase(), `${bid}%00`, `${bid}%20`, `%20${bid}`, `${bid}%2f..%2f${A.organizationId}`, `%2e%2e/${bid}`, `${A.organizationId},${bid}`, `${bid}'--`, `${bid};DROP%20TABLE%20organizations`, '00000000-0000-0000-0000-000000000000', 'null', 'undefined', '*', '%25', 'x'.repeat(5000), bid.replace(/-/g, '')];
    for (const t of tricks) {
      for (const suffix of ['', '/projects', '/errors', '/members', '/audit-logs']) {
        const res = await fetch(`${app.url}/api/v1/orgs/${t}${suffix}`, { headers: { cookie: ownerA.session.cookie, accept: 'application/json' } });
        const text = await res.text();
        expect([400, 404], `${t.slice(0, 60)}${suffix} -> ${res.status}`).toContain(res.status);
        expect(text).not.toContain(B.projectId);
      }
    }
    const spoof = await api(app.url, 'GET', `/orgs/${A.organizationId}/projects?orgId=${bid}&organizationId=${bid}`, { session: ownerA.session, headers: { 'x-organization-id': bid, 'x-org-id': bid, 'x-nexus-org': bid } });
    expect(spoof.status).toBe(200);
    const ids = spoof.json.items.map((p: any) => p.id);
    expect(ids).toContain(A.projectId);
    expect(ids).not.toContain(B.projectId);
    for (const body of [{ name: 'p', organizationId: bid }, { name: 'p', organization_id: bid }, { name: 'p', orgId: bid }]) {
      expect((await api(app.url, 'POST', `/orgs/${A.organizationId}/projects`, { session: ownerA.session, body })).status).toBe(400);
    }
  });

  it("a session cannot delete or list another user's sessions", async () => {
    const t = await tenant('sess');
    const a = await actorIn(t.organizationId, 'owner');
    const b = await actorIn(t.organizationId, 'owner');
    const del = await api(app.url, 'DELETE', `/auth/sessions/${b.session.sessionId}`, { session: a.session });
    expect([403, 404]).toContain(del.status);
    expect((await api(app.url, 'GET', '/auth/me', { session: b.session })).status).toBe(200);
    expect(JSON.stringify((await api(app.url, 'GET', '/auth/sessions', { session: a.session })).json)).not.toContain(b.session.sessionId);
  });
});

describe('privilege escalation', () => {
  const orgPath = (id: string) => `/orgs/${id}`;
  async function world() {
    const { A } = await twoOrgs();
    const id = A.organizationId;
    return { A, id, owner: await actorIn(id, 'owner') };
  }
  const roleOf = async (w: { id: string; owner: Actor }, userId: string): Promise<string | null> => {
    const r = await api(app.url, 'GET', `/orgs/${w.id}/members`, { session: w.owner.session });
    return (r.json.members.find((x: any) => x.userId === userId)?.role as string | undefined) ?? null;
  };

  it('nobody can grant, take or be promoted to owner through role change, invitation or mass assignment', async () => {
    const w = await world();
    const viewer = await actorIn(w.id, 'viewer'); const eng = await actorIn(w.id, 'engineer'); const admin = await actorIn(w.id, 'admin');
    for (const actor of [viewer, eng, admin]) {
      for (const target of [viewer, eng, admin, actor]) {
        const res = await api(app.url, 'PATCH', `${orgPath(w.id)}/members/${target.id}`, { session: actor.session, body: { role: 'owner' } });
        expect(res.status, `${actor.id === target.id ? 'self' : 'other'} -> owner`).toBe(403);
      }
    }
    expect((await api(app.url, 'PATCH', `${orgPath(w.id)}/members/${viewer.id}`, { session: w.owner.session, body: { role: 'owner' } })).status).toBe(403);
    for (const role of ['owner', 'superadmin', 'ADMIN ', '', null, 1, ['admin']]) {
      expect((await api(app.url, 'POST', `${orgPath(w.id)}/invitations`, { session: w.owner.session, body: { email: `e-${uuidv7().slice(-8)}@example.test`, role } })).status, JSON.stringify(role)).toBe(400);
    }
    for (const extra of [{ invitedBy: viewer.id }, { organizationId: uuidv7() }, { status: 'accepted' }]) {
      expect((await api(app.url, 'POST', `${orgPath(w.id)}/invitations`, { session: w.owner.session, body: { email: `e-${uuidv7().slice(-8)}@example.test`, role: 'admin', ...extra } })).status).toBe(400);
    }
    for (const u of [viewer, eng, admin]) expect(await roleOf(w, u.id)).not.toBe('owner');
  });

  it('role-change hierarchy: low roles manage nobody; admin cannot touch peers or owners; owner-only operations stay owner-only', async () => {
    const w = await world();
    const viewer = await actorIn(w.id, 'viewer'); const eng = await actorIn(w.id, 'engineer'); const admin = await actorIn(w.id, 'admin'); const admin2 = await actorIn(w.id, 'admin');
    const patch = (actor: Actor, target: { id: string }, role: Role) => api(app.url, 'PATCH', `${orgPath(w.id)}/members/${target.id}`, { session: actor.session, body: { role } });
    const del = (actor: Actor, target: { id: string }) => api(app.url, 'DELETE', `${orgPath(w.id)}/members/${target.id}`, { session: actor.session });
    for (const actor of [viewer, eng]) {
      expect((await patch(actor, viewer, 'admin')).status).toBe(403);
      expect((await patch(actor, actor, 'admin')).status).toBe(403); // self-promotion
      expect((await del(actor, admin)).status).toBe(403);
    }
    expect((await patch(admin, admin2, 'viewer')).status).toBe(403); // peer demotion
    expect((await patch(admin, w.owner, 'viewer')).status).toBe(403); // owner demotion by admin
    expect((await del(admin, admin2)).status).toBe(403);
    expect((await del(admin, w.owner)).status).toBe(403);
    expect(await roleOf(w, admin2.id)).toBe('admin');
    expect(await roleOf(w, w.owner.id)).toBe('owner');
    expect((await patch(admin, eng, 'viewer')).status).toBe(200); // positive control: strictly lower roles are manageable
    expect(await roleOf(w, eng.id)).toBe('viewer');
    expect((await api(app.url, 'POST', `${orgPath(w.id)}/ownership-transfer`, { session: admin.session, body: { userId: admin.id } })).status).toBe(403);
    expect((await api(app.url, 'DELETE', orgPath(w.id), { session: admin.session })).status).toBe(403);
    expect((await api(app.url, 'GET', orgPath(w.id), { session: w.owner.session })).status).toBe(200);
  });

  it('the last owner cannot be demoted, removed or leave; transfer needs an existing member and an owner actor', async () => {
    const { A } = await twoOrgs();
    const id = A.organizationId;
    const solo = await actorIn(id, 'owner');
    const other = await actorIn(id, 'admin');
    const base = orgPath(id);
    for (const r of [await api(app.url, 'PATCH', `${base}/members/${solo.id}`, { session: solo.session, body: { role: 'admin' } }), await api(app.url, 'DELETE', `${base}/members/${solo.id}`, { session: solo.session }), await api(app.url, 'POST', `${base}/leave`, { session: solo.session })]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect((await api(app.url, 'GET', `${base}/members`, { session: solo.session })).json.members.filter((x: any) => x.role === 'owner')).toHaveLength(1);
    const stranger = await plainUser();
    const outsider = await api(app.url, 'POST', `${base}/ownership-transfer`, { session: solo.session, body: { userId: stranger.id } });
    expect(outsider.status).toBeGreaterThanOrEqual(400);
    expect(outsider.status).toBeLessThan(500);
    expect((await api(app.url, 'GET', `${base}/members`, { session: solo.session })).json.members.some((x: any) => x.userId === stranger.id)).toBe(false);
    expect((await api(app.url, 'POST', `${base}/ownership-transfer`, { session: solo.session, body: { userId: other.id } })).status).toBe(200);
    expect((await api(app.url, 'DELETE', base, { session: solo.session })).status).toBe(403); // former owner lost owner-only power at once
    expect((await api(app.url, 'POST', `${base}/ownership-transfer`, { session: solo.session, body: { userId: solo.id } })).status).toBe(403);
  });

  it('role changes and removal take effect on the VERY NEXT request of an already-issued session', async () => {
    const w = await world();
    const victim = await actorIn(w.id, 'admin');
    const projects = `${orgPath(w.id)}/projects`;
    expect((await api(app.url, 'POST', projects, { session: victim.session, body: { name: 'Allowed', slug: `a-${uuidv7().slice(-8)}` } })).status).toBe(201);
    expect((await api(app.url, 'PATCH', `${orgPath(w.id)}/members/${victim.id}`, { session: w.owner.session, body: { role: 'viewer' } })).status).toBe(200);
    expect((await api(app.url, 'POST', projects, { session: victim.session, body: { name: 'Denied', slug: `d-${uuidv7().slice(-8)}` } })).status).toBe(403);
    expect((await api(app.url, 'GET', `${orgPath(w.id)}/audit-logs`, { session: victim.session })).status).toBe(403);
    expect((await api(app.url, 'GET', projects, { session: victim.session })).status).toBe(200);
    expect((await api(app.url, 'DELETE', `${orgPath(w.id)}/members/${victim.id}`, { session: w.owner.session })).status).toBe(204);
    for (const r of ORG_ROUTES.filter((x) => x.m === 'GET')) {
      expect((await call(r, { orgId: w.id, projectId: w.A.projectId, keyId: w.A.apiKeyId }, victim.session)).status, `${key(r)} after removal`).toBe(404);
    }
    expect(JSON.stringify((await api(app.url, 'GET', '/orgs', { session: victim.session })).json)).not.toContain(w.id);
  });

  it('a deleted organization is indistinguishable from a missing one for its former owner, and its API keys stop working', async () => {
    const { A } = await twoOrgs();
    const owner = await actorIn(A.organizationId, 'owner');
    expect((await api(app.url, 'DELETE', orgPath(A.organizationId), { session: owner.session })).status).toBe(204);
    for (const r of ORG_ROUTES) {
      expect((await call(r, { orgId: A.organizationId, projectId: A.projectId, keyId: A.apiKeyId }, owner.session)).status, `${key(r)} after org deletion`).toBe(404);
    }
  });

  // Regression test for a fixed vulnerability: auth_lookup_api_key / ApiKeyService.authenticate used to ignore organizations.deleted_at,
  // so API keys of a soft-deleted organization kept authenticating and ingestion answered 202 into a deleted tenant. Now a plain test.
  it('API keys of a soft-deleted organization must stop authenticating (ingestion 401)', async () => {
    const { A } = await twoOrgs();
    const owner = await actorIn(A.organizationId, 'owner');
    expect((await api(app.url, 'DELETE', orgPath(A.organizationId), { session: owner.session })).status).toBe(204);
    expect((await post(app.url, { key: A.apiKey })).status).toBe(401);
  });

  it('creating an organization makes the caller owner of the NEW org only and ignores mass-assigned fields', async () => {
    const u = await plainUser();
    expect((await api(app.url, 'POST', '/orgs', { session: u.session, body: { name: 'My Org' } })).status).toBeLessThan(300);
    const { A } = await twoOrgs();
    expect((await api(app.url, 'GET', orgPath(A.organizationId), { session: u.session })).status).toBe(404);
    for (const body of [{ name: 'xx', role: 'owner' }, { name: 'xx', ownerId: u.id }, { name: 'xx', id: A.organizationId }]) {
      expect((await api(app.url, 'POST', '/orgs', { session: u.session, body })).status).toBe(400);
    }
  });

  it('SECURITY.md 3: an unverified account cannot obtain a session through login (the only session-issuing path)', async () => {
    const { hashPassword } = await import('../src/modules/identity/index.js');
    const pw = 'correct horse battery staple';
    const u = await createUser({ verified: false, passwordHash: await hashPassword(pw) });
    const res = await fetch(`${app.url}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: pw }) });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect((await pools.owner.query('SELECT 1 FROM user_sessions WHERE user_id = $1', [u.id])).rowCount).toBe(0);
    await pools.owner.query('DELETE FROM auth_throttle');
  });

  // Defense in depth (formerly reported as a gap): AuthGuard/OrgGuard must not honor sessions of unverified users on organization routes
  // even though login refuses them today. SECURITY.md 3: "Email verification required before access to organizations".
  it('guards reject sessions of unverified users on organization routes', async () => {
    const { A } = await twoOrgs();
    const u = await createUser({ verified: false });
    await addMember(A.organizationId, u.id, 'owner');
    const res = await api(app.url, 'GET', `/orgs/${A.organizationId}/projects`, { session: await createSession(u.id) });
    expect([401, 403, 404]).toContain(res.status);
  });
});
