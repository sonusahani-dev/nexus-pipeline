// Task 3.18 gate (security-matrix completeness, second layer). `security-matrix.test.ts` "route table is complete" already enumerates every route the booted
// Express router registers and fails when a route has no matrix row (and checks guard/permission metadata against the row). That test cannot catch one thing: a
// NEW route that is added to the matrix as kind 'public' or 'credential' (no session guard) because the author needed it open. This gate pins the complete set of
// routes that carry NO session guard to an explicit, documented exemption list, so opening a route is a deliberate edit of this file, and it asserts that every
// other registered route sits behind AuthGuard or (for /orgs/:orgId/*) OrgGuard with a permission.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiscoveryService, ModulesContainer } from '@nestjs/core';
import { AuthGuard, OrgGuard, PERMISSION_KEY } from '../src/modules/platform/index.js';
import { PHASE3_ROUTES } from './matrix-routes/index.js';
import { bootApp, pools, type Booted } from './helpers.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

/** The ONLY routes allowed to exist without a session guard, each with the reason and the replacement control. */
const EXEMPT: Record<string, string> = {
  'POST /auth/register': 'public sign-up entry point; throttled, hash limiter (SECURITY.md 3, D3)',
  'POST /auth/verify-email': 'public; possession of the emailed token is the credential (D2)',
  'POST /auth/resend-verification': 'public; throttled, never reveals account existence',
  'POST /auth/login': 'public; throttled per account and IP (D1, D4)',
  'POST /auth/forgot-password': 'public; throttled, never reveals account existence',
  'POST /auth/reset-password': 'public; possession of the emailed token is the credential',
  'GET /health/live': 'liveness probe, no data',
  'GET /health/ready': 'readiness probe, no tenant data',
  'GET /health/ingest': 'ingest admission probe, no tenant data',
  'POST /ingest/events': 'credential-scoped: project API key (ADR-004 3.4), identity from the credential',
  'POST /ingest/deployments': 'credential-scoped: project API key (CI deployment adapter, task 3.12), identity from the credential',
  'POST /otlp/v1/logs': 'credential-scoped: project API key as Bearer, authentication before decoding (tasks 3.3, 3.14)',
  'POST /otlp/v1/metrics': 'credential-scoped: project API key as Bearer, authentication before decoding (tasks 3.3, 3.15)',
};

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
function controllers(): Map<string, { guarded: 'org' | 'authed' | 'none'; perm?: string }> {
  const out = new Map<string, { guarded: 'org' | 'authed' | 'none'; perm?: string }>();
  for (const w of new DiscoveryService(app.app.get(ModulesContainer)).getControllers()) {
    const cls = w.metatype as unknown as (new (...a: never[]) => unknown) | null;
    if (!cls) continue;
    const base = String(Reflect.getMetadata('path', cls) ?? '');
    for (const name of Object.getOwnPropertyNames(cls.prototype)) {
      const fn = (cls.prototype as Record<string, unknown>)[name];
      if (typeof fn !== 'function') continue;
      const method = Reflect.getMetadata('method', fn) as number | undefined;
      if (method === undefined) continue;
      const sub = String(Reflect.getMetadata('path', fn) ?? '');
      const path = '/' + [base, sub].filter((x) => x && x !== '/').join('/').replace(/^\/+/, '');
      const guards = [...((Reflect.getMetadata('__guards__', cls) as unknown[]) ?? []), ...((Reflect.getMetadata('__guards__', fn) as unknown[]) ?? [])];
      const perm = (Reflect.getMetadata(PERMISSION_KEY, fn) ?? Reflect.getMetadata(PERMISSION_KEY, cls)) as string | undefined;
      out.set(`${METHODS[method]} ${path}`, { guarded: guards.includes(OrgGuard) ? 'org' : guards.includes(AuthGuard) ? 'authed' : 'none', ...(perm ? { perm } : {}) });
    }
  }
  return out;
}

describe('security-matrix completeness gate: unguarded routes are an explicit exemption list', () => {
  it('the routes without a session guard are exactly the documented exemptions (a new open route fails here until it is listed with a reason)', () => {
    const open = [...controllers()].filter(([, v]) => v.guarded === 'none').map(([k]) => k).sort();
    expect(open).toEqual(Object.keys(EXEMPT).sort());
  });

  it('every other route is behind AuthGuard or OrgGuard, and every /orgs/:orgId/* route is behind OrgGuard with a permission', () => {
    const all = controllers();
    expect(all.size).toBeGreaterThan(60);
    const bad: string[] = [];
    for (const [k, v] of all) {
      if (v.guarded === 'none') continue;
      const path = k.split(' ')[1]!;
      if (path.startsWith('/orgs/:orgId/') || path === '/orgs/:orgId') { if (v.guarded !== 'org' || !v.perm) bad.push(`${k}: org route without OrgGuard + permission`); }
    }
    expect(bad).toEqual([]);
  });

  it('every Phase 3 matrix row is a registered route with matching guard kind, and every registered Phase 3 route has a row (reuses the security-matrix route files)', () => {
    const all = controllers();
    const rows = new Map(PHASE3_ROUTES.map((r) => [`${r.m} ${r.p}`, r]));
    expect(rows.size).toBe(PHASE3_ROUTES.length); // no duplicate rows
    for (const [k, r] of rows) {
      const f = all.get(k);
      expect(f, `${k} has a matrix row but is not registered`).toBeDefined();
      if (r.kind === 'org') { expect(f!.guarded, k).toBe('org'); expect(f!.perm, k).toBe(r.perm); }
      else expect(f!.guarded, `${k} (${r.kind}) must be unguarded and listed in EXEMPT`).toBe('none');
      if (r.kind !== 'org') expect(EXEMPT[k], `${k} is a ${r.kind} row without an exemption reason`).toBeDefined();
    }
    // Phase 3 route prefixes: anything registered under them must have a row
    const phase3Prefixes = ['/orgs/:orgId/rules', '/orgs/:orgId/incidents', '/orgs/:orgId/deployments', '/orgs/:orgId/logs', '/orgs/:orgId/metrics', '/orgs/:orgId/channels', '/orgs/:orgId/dependencies', '/orgs/:orgId/errors/:id/status', '/otlp'];
    const missing = [...all.keys()].filter((k) => phase3Prefixes.some((p) => k.split(' ')[1]!.startsWith(p)) && !rows.has(k));
    expect(missing).toEqual([]);
  });
});
