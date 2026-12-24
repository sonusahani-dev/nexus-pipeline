// API key management through the product + revocation/cache behavior of ApiKeyService (docs/API-KEY-REVOCATION-REVIEW.md).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, makeDb, requireEnv, type Db } from '@nexus/database';
import { uuidv7, type Role } from '@nexus/shared';
import { api, bootApp, event, pools, post, tenant, type Booted } from './helpers.js';
import { actorIn, auditRows, ownerQuery } from './catalog-util.js';
import { ApiKeyService, KEY_CACHE_MAX_ENTRIES, KEY_CACHE_TTL_MS, KEY_NEGATIVE_TTL_MS } from '../src/modules/catalog/api-key.service.js';
import { ROTATION_OVERLAP_MS } from '../src/modules/catalog/api-keys-admin.service.js';
import { generateApiKey } from '../src/modules/catalog/api-key.js';

let app: Booted;
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 3 });
const appDb: Db = makeDb(appPool);
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const ROLES: Role[] = ['viewer', 'engineer', 'admin', 'owner'];
const keysPath = (orgId: string, projectId: string) => `/orgs/${orgId}/projects/${projectId}/api-keys`;
const ingest = (key: string) => post(app.url, { key, body: { schema_version: 1, events: [event()] } });
const createKey = async (orgId: string, projectId: string, session: any, environment = 'production', name = 'ci key') => api(app.url, 'POST', keysPath(orgId, projectId), { session, body: { name, environment } });

describe('api keys: create / list / secrets', () => {
  it('create returns the full key exactly once; list never exposes secrets or hashes; audit has no secret; the key works for ingestion', async () => {
    const t = await tenant('keys1');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createKey(t.organizationId, t.projectId, admin.session, 'staging', 'Staging deploy');
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.json).toMatchObject({ name: 'Staging deploy', environment: 'staging', status: 'active', lastUsedAt: null, revokeAt: null });
    const full: string = r.json.key;
    expect(full).toMatch(/^nxs_staging_[a-z0-9]{12}_[A-Za-z0-9_-]{40,}$/);
    const secret = full.split('_').slice(3).join('_');
    expect(full).toContain(r.json.prefix);
    // list: allowed fields only
    const list = await api(app.url, 'GET', keysPath(t.organizationId, t.projectId), { session: admin.session });
    expect(list.status).toBe(200);
    const row = list.json.items.find((k: any) => k.id === r.json.id);
    expect(Object.keys(row).sort()).toEqual(['createdAt', 'environment', 'id', 'lastUsedAt', 'name', 'prefix', 'revokeAt', 'revokedAt', 'status']);
    const raw = JSON.stringify(list.json);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(full);
    expect(raw).not.toMatch(/secret|hash|"key"/i);
    // audit never holds the secret
    const rows = await auditRows(t.organizationId, 'api_key.created');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: admin.id, target_id: r.json.id });
    expect(rows[0]!.data_text).not.toContain(secret);
    expect(rows[0]!.data).toMatchObject({ prefix: r.json.prefix, environment: 'staging', projectId: t.projectId });
    // stored hash is not the key
    const stored = await ownerQuery(t.organizationId, 'SELECT encode(secret_hash, \'escape\') AS h FROM api_keys WHERE id = $1', [r.json.id]);
    expect(stored.rows[0].h).not.toContain(secret);
    // (the seeded project only had a production environment: the staging one was created on demand)
  });

  it('keys for a managed project work against ingestion and carry that project and environment', async () => {
    const t = await tenant('keys2');
    const admin = await actorIn(t.organizationId, 'owner');
    const p = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: admin.session, body: { name: 'Managed', slug: 'managed' } })).json;
    const staging = await createKey(t.organizationId, p.id, admin.session, 'staging');
    const dev = await createKey(t.organizationId, p.id, admin.session, 'development');
    expect(staging.status).toBe(201);
    expect(dev.status).toBe(201);
    const ok = await ingest(staging.json.key);
    expect(ok.status).toBe(202);
    const inbox = await ownerQuery(t.organizationId, 'SELECT project_id, environment_id, api_key_id FROM ingest_requests WHERE id = $1', [ok.json.request_id]);
    expect(inbox.rows[0]).toMatchObject({ project_id: p.id, api_key_id: staging.json.id });
    expect(inbox.rows[0].environment_id).toBe(p.environments.find((e: any) => e.name === 'staging').id);
    // last_used_at is stamped (first use) and visible in the list, never the secret
    await new Promise((r) => setTimeout(r, 300));
    const list = await api(app.url, 'GET', keysPath(t.organizationId, p.id), { session: admin.session });
    expect(list.json.items.find((k: any) => k.id === staging.json.id).lastUsedAt).toBeTruthy();
    expect(list.json.items.find((k: any) => k.id === dev.json.id).lastUsedAt).toBeNull();
  });

  it('validation: unknown environment/fields, missing name; bad ids are 404', async () => {
    const t = await tenant('keys3');
    const admin = await actorIn(t.organizationId, 'admin');
    for (const body of [{ name: 'x', environment: 'qa' }, { name: 'x' }, { environment: 'production' }, { name: 'x', environment: 'production', prefix: 'abc' }, { name: '', environment: 'production' }]) {
      const r = await api(app.url, 'POST', keysPath(t.organizationId, t.projectId), { session: admin.session, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await createKey(t.organizationId, 'not-a-uuid', admin.session)).status).toBe(404);
    expect((await createKey(t.organizationId, uuidv7(), admin.session)).status).toBe(404);
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${uuidv7()}/revoke`, { session: admin.session })).status).toBe(404);
  });
});

describe('api keys: authorization, CSRF, tenancy', () => {
  it('endpoint x role matrix: viewer/engineer 403 on list/create/revoke/rotate; admin/owner allowed', async () => {
    const t = await tenant('keysm');
    const owner = await actorIn(t.organizationId, 'owner');
    const victim = (await createKey(t.organizationId, t.projectId, owner.session)).json;
    for (const role of ROLES) {
      const u = await actorIn(t.organizationId, role);
      const ok = role === 'admin' || role === 'owner';
      const base = keysPath(t.organizationId, t.projectId);
      expect((await api(app.url, 'GET', base, { session: u.session })).status, `${role} list`).toBe(ok ? 200 : 403);
      expect((await createKey(t.organizationId, t.projectId, u.session, 'production', `by ${role}`)).status, `${role} create`).toBe(ok ? 201 : 403);
      const rot = await api(app.url, 'POST', `${base}/${victim.id}/rotate`, { session: u.session, body: {} });
      if (!ok) expect(rot.status, `${role} rotate`).toBe(403);
      if (!ok) expect((await api(app.url, 'POST', `${base}/${victim.id}/revoke`, { session: u.session })).status, `${role} revoke`).toBe(403);
    }
    // nothing was revoked by the forbidden attempts; the rotating key was rotated only by admin/owner
    const list = await api(app.url, 'GET', keysPath(t.organizationId, t.projectId), { session: owner.session });
    expect(list.json.items.filter((k: any) => k.name.startsWith('by viewer') || k.name.startsWith('by engineer'))).toHaveLength(0);
    expect((await ingest(t.apiKey)).status).toBe(202);
    // admin can revoke
    const admin = await actorIn(t.organizationId, 'admin');
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${victim.id}/revoke`, { session: admin.session })).status).toBe(200);
  });

  it('unauthenticated is 401 and CSRF is required on create, revoke and rotate', async () => {
    const t = await tenant('keyscsrf');
    const u = await actorIn(t.organizationId, 'owner');
    const k = (await createKey(t.organizationId, t.projectId, u.session)).json;
    const base = keysPath(t.organizationId, t.projectId);
    expect((await api(app.url, 'GET', base)).status).toBe(401);
    expect((await api(app.url, 'POST', base, { body: { name: 'x', environment: 'production' } })).status).toBe(401);
    const muts: Array<[string, unknown?]> = [[base, { name: 'x', environment: 'production' }], [`${base}/${k.id}/revoke`], [`${base}/${k.id}/rotate`, {}]];
    for (const [path, body] of muts) {
      const r = await api(app.url, 'POST', path, { session: u.session, ...(body ? { body } : {}), csrf: false });
      expect(r.status, path).toBe(403);
      expect(r.json.code).toBe('csrf_failed');
      expect((await api(app.url, 'POST', path, { session: u.session, ...(body ? { body } : {}), origin: 'https://evil.example' })).status).toBe(403);
    }
    expect((await ingest(k.key)).status).toBe(202); // nothing happened
  });

  it('cross-tenant: org A admin cannot list, revoke, rotate or create keys on org B (404), even with real ids', async () => {
    const a = await tenant('kxa');
    const b = await tenant('kxb');
    const ua = await actorIn(a.organizationId, 'owner');
    const ub = await actorIn(b.organizationId, 'owner');
    const bk = (await createKey(b.organizationId, b.projectId, ub.session)).json;
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', keysPath(a.organizationId, b.projectId)],
      ['POST', keysPath(a.organizationId, b.projectId), { name: 'x', environment: 'production' }],
      ['POST', `${keysPath(a.organizationId, b.projectId)}/${bk.id}/revoke`],
      ['POST', `${keysPath(a.organizationId, a.projectId)}/${bk.id}/revoke`], // own project, foreign key id
      ['POST', `${keysPath(a.organizationId, b.projectId)}/${bk.id}/rotate`, {}],
      ['GET', keysPath(b.organizationId, b.projectId)], // foreign org url
      ['POST', `${keysPath(b.organizationId, b.projectId)}/${bk.id}/revoke`],
    ];
    for (const [m, path, body] of attempts) {
      const r = await api(app.url, m, path, { session: ua.session, ...(body ? { body } : {}) });
      expect(r.status, `${m} ${path}`).toBe(404);
      expect(JSON.stringify(r.json)).not.toContain(bk.prefix);
    }
    expect((await ingest(bk.key)).status).toBe(202); // B's key untouched
    expect(JSON.stringify((await api(app.url, 'GET', keysPath(a.organizationId, a.projectId), { session: ua.session })).json)).not.toContain(bk.prefix);
  });

  it('audit rolls back with a failing revoke: the key stays active and no audit row exists', async () => {
    const t = await tenant('keysrb');
    const u = await actorIn(t.organizationId, 'owner');
    const k = (await createKey(t.organizationId, t.projectId, u.session)).json;
    const fn = `fail_audit_${t.organizationId.replace(/-/g, '')}`;
    await pools.owner.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.organization_id = '${t.organizationId}' AND NEW.action = 'api_key.revoked' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$`);
    await pools.owner.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      const r = await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${k.id}/revoke`, { session: u.session });
      expect(r.status).toBe(500);
      expect((await ownerQuery(t.organizationId, 'SELECT status FROM api_keys WHERE id = $1', [k.id])).rows[0].status).toBe('active');
      expect(await auditRows(t.organizationId, 'api_key.revoked')).toHaveLength(0);
      expect((await ingest(k.key)).status).toBe(202);
    } finally {
      await pools.owner.query(`DROP TRIGGER ${fn} ON audit_logs`);
      await pools.owner.query(`DROP FUNCTION ${fn}()`);
    }
  });
});

describe('revocation: in-process immediacy', () => {
  it('revoke => ingestion with that key is 401 IMMEDIATELY even though the key was cached; revoke is idempotent and audited once', async () => {
    const t = await tenant('revoke1');
    const u = await actorIn(t.organizationId, 'admin');
    const k = (await createKey(t.organizationId, t.projectId, u.session)).json;
    expect((await ingest(k.key)).status).toBe(202); // now cached in the app process
    expect((await ingest(k.key)).status).toBe(202);
    const rev = await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${k.id}/revoke`, { session: u.session });
    expect(rev.status).toBe(200);
    expect(rev.json).toMatchObject({ id: k.id, status: 'revoked' });
    expect(rev.json.revokedAt).toBeTruthy();
    const denied = await ingest(k.key);
    expect(denied.status).toBe(401);
    expect(denied.json.detail).toMatch(/revoked/);
    const again = await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${k.id}/revoke`, { session: u.session });
    expect(again.status).toBe(200);
    expect(again.json.revokedAt).toBe(rev.json.revokedAt);
    const rows = await auditRows(t.organizationId, 'api_key.revoked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: u.id, target_id: k.id });
    expect(rows[0]!.data_text).not.toContain(k.key);
    // the project's other key (seed) is unaffected
    expect((await ingest(t.apiKey)).status).toBe(202);
  });

  it('archiving a project stops its keys at once (in-process), archived projects get no new keys, and the project cannot be rotated into', async () => {
    const t = await tenant('arch1');
    const u = await actorIn(t.organizationId, 'owner');
    const p = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'Doomed', slug: 'doomed' } })).json;
    const k = (await createKey(t.organizationId, p.id, u.session)).json;
    expect((await ingest(k.key)).status).toBe(202);
    expect((await api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${p.id}/archive`, { session: u.session })).status).toBe(200);
    const denied = await ingest(k.key);
    expect(denied.status).toBe(401);
    expect(denied.json.detail).toMatch(/revoked/);
    const nk = await createKey(t.organizationId, p.id, u.session);
    expect(nk.status).toBe(409);
    expect(nk.json.code).toBe('project_archived');
    const rot = await api(app.url, 'POST', `${keysPath(t.organizationId, p.id)}/${k.id}/rotate`, { session: u.session, body: {} });
    expect(rot.status).toBe(409);
    expect((await ingest(t.apiKey)).status).toBe(202); // the org's other project is unaffected
    // keys of an archived project can still be listed and revoked (cleanup)
    expect((await api(app.url, 'GET', keysPath(t.organizationId, p.id), { session: u.session })).status).toBe(200);
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, p.id)}/${k.id}/revoke`, { session: u.session })).status).toBe(200);
  });

  it('rotate: new key works at once, old key keeps working for the 24 h overlap then stops; audit has both ids and no secrets', async () => {
    const t = await tenant('rot1');
    const u = await actorIn(t.organizationId, 'admin');
    const old = (await createKey(t.organizationId, t.projectId, u.session, 'production', 'svc')).json;
    expect((await ingest(old.key)).status).toBe(202);
    const rot = await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${old.id}/rotate`, { session: u.session, body: {} });
    expect(rot.status).toBe(201);
    expect(rot.headers.get('cache-control')).toBe('no-store');
    expect(rot.json.key.name).toBe('svc');
    expect(rot.json.key.environment).toBe('production');
    expect(rot.json.previous).toMatchObject({ id: old.id, status: 'rotating' });
    const delta = Date.parse(rot.json.previous.revokeAt) - Date.now();
    expect(Math.abs(delta - ROTATION_OVERLAP_MS)).toBeLessThan(60_000);
    expect((await ingest(rot.json.key.key)).status).toBe(202);
    expect((await ingest(old.key)).status).toBe(202); // overlap
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${old.id}/rotate`, { session: u.session, body: {} })).status).toBe(409); // already rotating
    const rows = await auditRows(t.organizationId, 'api_key.rotated');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data).toMatchObject({ oldKeyId: old.id, newKeyId: rot.json.key.id });
    expect(rows[0]!.data_text).not.toContain(rot.json.key.key);
    expect(rows[0]!.data_text).not.toContain(old.key);
    // a service instance whose clock is past revoke_at refuses the old key (expiry is evaluated per request, not cached)
    let now = Date.now();
    const later = new ApiKeyService(appDb, { now: () => now });
    await later.authenticate(`Bearer ${old.key}`);
    now += ROTATION_OVERLAP_MS + 1000;
    await expect(later.authenticate(`Bearer ${old.key}`)).rejects.toMatchObject({ httpStatus: 401 });
    await later.authenticate(`Bearer ${rot.json.key.key}`);
    // revoking a rotating key ends the overlap at once
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${old.id}/revoke`, { session: u.session })).status).toBe(200);
    expect((await ingest(old.key)).status).toBe(401);
  });
});

describe('revocation: other instances within KEY_CACHE_TTL_MS (fake clock) and cache bounds', () => {
  it('a second ApiKeyService instance (own cache, injected clock) keeps accepting a revoked key until the TTL expires, then rejects', async () => {
    const t = await tenant('ttl1');
    const u = await actorIn(t.organizationId, 'admin');
    const k = (await createKey(t.organizationId, t.projectId, u.session)).json;
    let now = Date.now();
    const other = new ApiKeyService(appDb, { now: () => now });
    await other.authenticate(`Bearer ${k.key}`); // cached in instance B
    expect((await api(app.url, 'POST', `${keysPath(t.organizationId, t.projectId)}/${k.id}/revoke`, { session: u.session })).status).toBe(200);
    expect((await ingest(k.key)).status).toBe(401); // instance A (the API process): immediate
    await other.authenticate(`Bearer ${k.key}`); // instance B: stale but inside the documented window
    now += KEY_CACHE_TTL_MS - 1;
    await other.authenticate(`Bearer ${k.key}`);
    now += 2; // TTL elapsed
    await expect(other.authenticate(`Bearer ${k.key}`)).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('same for an archived project on another instance: accepted inside the TTL, rejected after it', async () => {
    const t = await tenant('ttl2');
    const u = await actorIn(t.organizationId, 'owner');
    const p = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'A', slug: 'a-proj' } })).json;
    const k = (await createKey(t.organizationId, p.id, u.session)).json;
    let now = Date.now();
    const other = new ApiKeyService(appDb, { now: () => now });
    await other.authenticate(`Bearer ${k.key}`);
    await api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${p.id}/archive`, { session: u.session });
    await other.authenticate(`Bearer ${k.key}`); // stale within window
    now += KEY_CACHE_TTL_MS + 1;
    await expect(other.authenticate(`Bearer ${k.key}`)).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('negative results are cached only briefly: a key created right after a miss starts working after KEY_NEGATIVE_TTL_MS; invalidate() clears at once', async () => {
    const t = await tenant('neg1');
    let now = Date.now();
    const svc = new ApiKeyService(appDb, { now: () => now });
    const g = generateApiKey('production');
    await expect(svc.authenticate(`Bearer ${g.key}`)).rejects.toMatchObject({ httpStatus: 401 });
    // key appears (e.g. created on another instance) after the miss was cached
    const envId = (await ownerQuery(t.organizationId, "SELECT id FROM environments WHERE project_id = $1 AND name = 'production'", [t.projectId])).rows[0].id;
    await ownerQuery(t.organizationId, 'INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv7(), t.organizationId, t.projectId, envId, 'late', g.prefix, g.secretHash]);
    await expect(svc.authenticate(`Bearer ${g.key}`)).rejects.toMatchObject({ httpStatus: 401 }); // still negatively cached
    now += KEY_NEGATIVE_TTL_MS + 1;
    await expect(svc.authenticate(`Bearer ${g.key}`)).resolves.toMatchObject({ organizationId: t.organizationId });
    // invalidate drops the entry
    expect(svc.cacheSize).toBeGreaterThan(0);
    svc.invalidate(g.prefix);
    expect(svc.cacheSize).toBe(0);
    expect(KEY_NEGATIVE_TTL_MS).toBeLessThan(KEY_CACHE_TTL_MS);
  });

  it('the cache is bounded (LRU): a flood of random prefixes cannot grow it past the limit and evicts the oldest first', async () => {
    expect(KEY_CACHE_MAX_ENTRIES).toBe(10_000);
    const t = await tenant('lru1');
    const svc = new ApiKeyService(appDb, { now: () => Date.now() });
    svc.cacheLimit = 5;
    await svc.authenticate(`Bearer ${t.apiKey}`); // valid entry, oldest
    for (let i = 0; i < 12; i++) await expect(svc.authenticate(`Bearer ${generateApiKey('production').key}`)).rejects.toMatchObject({ httpStatus: 401 });
    expect(svc.cacheSize).toBe(5);
    // the valid key was evicted (oldest), and is simply re-read: still authenticates
    await expect(svc.authenticate(`Bearer ${t.apiKey}`)).resolves.toMatchObject({ keyId: t.apiKeyId });
    expect(svc.cacheSize).toBe(5);
  });
});
