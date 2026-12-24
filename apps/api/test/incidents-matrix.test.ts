// Route-table completeness and the generated role matrix for the INCIDENT routes only (task 3.9; the global matrix is security-matrix.test.ts).
// Every row of matrix-routes/incidents.ts must be a registered route with the same guard and permission metadata, every registered /incidents route
// must have a row, and every role x route call with random ids and body {} answers 403 (role lacks the permission), 404 or 400, never a 5xx.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiscoveryService, ModulesContainer } from '@nestjs/core';
import { ROLES, can, uuidv7, type Permission, type Role } from '@nexus/shared';
import { actorIn, api, bootApp, pools, type Booted } from './helpers.js';
import { OrgGuard, PERMISSION_KEY } from '../src/modules/platform/index.js';
import { ROUTES } from './matrix-routes/incidents.js';
import { rig } from './incidents-support.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const key = (r: { m: string; p: string }) => `${r.m} ${r.p}`;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

describe('incident route table', () => {
  it('registers exactly the rows of matrix-routes/incidents.ts under /orgs/:orgId/incidents (no missing row, no stale row)', () => {
    const router = (app.app.getHttpAdapter().getInstance() as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } }).router;
    const reg: string[] = [];
    for (const layer of router.stack) {
      if (!layer.route || !layer.route.path.startsWith('/api/v1/orgs/:orgId/incidents')) continue;
      for (const m of Object.keys(layer.route.methods)) if (!['head', 'options', '_all'].includes(m)) reg.push(`${m.toUpperCase()} ${layer.route.path.replace(/^\/api\/v1/, '')}`);
    }
    // dependency routes live under /incidents/... as well (task 3.10) and belong to their own route file
    const mine = reg.filter((r) => !/\/incidents\/(dependencies|service-dependencies)/.test(r)).sort();
    expect(ROUTES.map(key).sort()).toEqual(mine);
  });

  it('guard and permission metadata of each handler equals the row (OrgGuard + the named permission)', () => {
    const found = new Map<string, Permission | undefined>();
    const verbs = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
    for (const w of new DiscoveryService(app.app.get(ModulesContainer)).getControllers()) {
      const cls = w.metatype as unknown as (new (...a: never[]) => unknown) | null;
      if (!cls) continue;
      const base = String(Reflect.getMetadata('path', cls) ?? '');
      if (!base.startsWith('orgs/:orgId/incidents')) continue;
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        const fn = (cls.prototype as Record<string, unknown>)[name];
        if (typeof fn !== 'function') continue;
        const method = Reflect.getMetadata('method', fn) as number | undefined;
        if (method === undefined) continue;
        const sub = String(Reflect.getMetadata('path', fn) ?? '');
        const guards = [...((Reflect.getMetadata('__guards__', cls) as unknown[]) ?? []), ...((Reflect.getMetadata('__guards__', fn) as unknown[]) ?? [])];
        expect(guards.includes(OrgGuard), `${verbs[method]} ${base}/${sub}`).toBe(true);
        found.set(`${verbs[method]} /${[base, sub].filter((x) => x && x !== '/').join('/')}`, (Reflect.getMetadata(PERMISSION_KEY, fn) ?? Reflect.getMetadata(PERMISSION_KEY, cls)) as Permission | undefined);
      }
    }
    for (const r of ROUTES) {
      if (r.p.startsWith('/orgs/:orgId/incidents/dependencies')) continue;
      expect(found.has(key(r)), `${key(r)} not in controller metadata`).toBe(true);
      expect(found.get(key(r)), key(r)).toBe(r.perm);
    }
  });
});

describe('generated matrix: every incident route x role, random ids, body {}', () => {
  it('a role without the permission gets 403, a role with it never gets 403 or 5xx; anonymous is 401; another organization is 404 (never 5xx anywhere)', async () => {
    const r = await rig('inc-matrix');
    const other = await rig('inc-matrix-other');
    const actors = {} as Record<Role, Awaited<ReturnType<typeof actorIn>>>;
    for (const role of ROLES) actors[role] = await actorIn(r.orgId, role);
    const outsider = await actorIn(other.orgId, 'owner');
    let cells = 0;
    for (const route of ROUTES) {
      const path = (orgId: string) => route.p.replace(':orgId', orgId).replace(/:\w+/g, () => uuidv7());
      const body = UNSAFE.has(route.m) && route.m !== 'DELETE' ? {} : undefined;
      for (const role of ROLES) {
        const res = await api(app.url, route.m, `/${path(r.orgId).replace(/^\//, '')}`, { session: actors[role].session, ...(body !== undefined ? { body } : {}) });
        cells++;
        expect(res.status, `${key(route)} as ${role}`).toBeLessThan(500);
        if (can(role, route.perm!)) { expect(res.status, `${key(route)} as ${role}`).not.toBe(403); expect([200, 201, 204, 400, 404, 409, 422]).toContain(res.status); }
        else { expect(res.status, `${key(route)} as ${role}`).toBe(403); expect(res.json.code).toBe('forbidden'); }
      }
      const anon = await api(app.url, route.m, path(r.orgId), body !== undefined ? { body } : {});
      expect(anon.status, `${key(route)} anonymous`).toBe(401);
      const foreign = await api(app.url, route.m, path(r.orgId), { session: outsider.session, ...(body !== undefined ? { body } : {}) });
      expect(foreign.status, `${key(route)} foreign org`).toBe(404);
      cells += 2;
    }
    expect(cells).toBe(ROUTES.length * (ROLES.length + 2));
  });
});
