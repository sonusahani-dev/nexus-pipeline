// Workstream D: safe purge of ingest_idempotency. Real PostgreSQL (owner / app / worker roles), real HTTP ingestion for the concurrency test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createPool, loadEnv, makeDb, requireEnv, withTenant } from '@nexus/database';
import { bootApp, dbs, event, idempotencyRows, inboxRows, pools, post, sql, tenant, type Booted } from './helpers.js';
import {
  IDEMPOTENCY_RETENTION_DEFAULT_HOURS, IDEMPOTENCY_RETENTION_FLOOR_HOURS, resolveIdempotencyRetentionHours, runIdempotencyPurge,
} from '../src/modules/telemetry/idempotency-retention.js';

loadEnv();
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 3 });
const appDb = makeDb(appPool);
const H = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * H);
let api: Booted;
const timings: string[] = [];

/** Seeds rows for a tenant as OWNER under tenant context (FORCE RLS applies to the owner too). */
const seed = (t: { organizationId: string; projectId: string }, n: number, ageHours: number, prefix = 'k') =>
  withTenant(dbs.owner, t.organizationId, (tx) => tx.execute(sql`
    INSERT INTO ingest_idempotency (organization_id, project_id, idempotency_key, request_id, request_received_at, created_at)
    SELECT ${t.organizationId}::uuid, ${t.projectId}::uuid, ${prefix}::text || '-' || ${ageHours}::text || '-' || g, gen_random_uuid(), ${ago(ageHours)}::timestamptz, ${ago(ageHours)}::timestamptz FROM generate_series(1, ${n}::int) g`));
const keysOf = async (orgId: string) => (await idempotencyRows(orgId)).map((r) => r.idempotencyKey);
const call = (pool: typeof pools.worker, cutoff: Date, batch: number) =>
  pool.query<{ n: number }>('SELECT public.purge_ingest_idempotency($1::timestamptz, $2::int) AS n', [cutoff, batch]).then((r) => r.rows[0]!.n);
const drainAll = async () => { for (;;) if ((await call(pools.worker, ago(1000), 5000)) === 0) break; };

// This suite hammers one project: lift workstream C's admission limits (rate limiting is not under test here).
const LIFT = ['NEXUS_INGEST_PROJECT_EPS', 'NEXUS_INGEST_PROJECT_BURST', 'NEXUS_INGEST_ORG_EPS', 'NEXUS_INGEST_ORG_BURST', 'NEXUS_INGEST_REQUESTS_PER_SECOND', 'NEXUS_INGEST_REQUEST_BURST'];
const savedEnv = new Map(LIFT.map((k) => [k, process.env[k]]));
beforeAll(async () => { for (const k of LIFT) process.env[k] = '1000000'; api = await bootApp(); await drainAll(); });
afterAll(async () => {
  console.log(`[idempotency-retention timings]\n${timings.join('\n')}`);
  await api.close();
  for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await appPool.end();
  await Promise.all(Object.values(pools).map((p) => p.end()));
});

describe('retention configuration', () => {
  it('defaults to 72 h and accepts values at or above the floor', () => {
    expect(resolveIdempotencyRetentionHours({})).toBe(IDEMPOTENCY_RETENTION_DEFAULT_HOURS);
    expect(resolveIdempotencyRetentionHours({ INGEST_IDEMPOTENCY_RETENTION_HOURS: '' })).toBe(72);
    expect(resolveIdempotencyRetentionHours({ INGEST_IDEMPOTENCY_RETENTION_HOURS: '72' })).toBe(72);
    expect(resolveIdempotencyRetentionHours({ INGEST_IDEMPOTENCY_RETENTION_HOURS: '168' })).toBe(168);
  });
  it('can never be configured below the floor (or to garbage / absurd values)', () => {
    expect(IDEMPOTENCY_RETENTION_FLOOR_HOURS).toBe(72);
    for (const v of ['71.9', '24', '1', '0', '-5', 'abc', 'NaN', 'Infinity', '100000']) {
      expect(() => resolveIdempotencyRetentionHours({ INGEST_IDEMPOTENCY_RETENTION_HOURS: v }), v).toThrow(/INGEST_IDEMPOTENCY_RETENTION_HOURS/);
    }
  });
  it('the database enforces the floor too: a cutoff younger than 72 h purges nothing young, whatever the caller passes', async () => {
    const t = await tenant('floor');
    await seed(t, 3, 10, 'young'); await seed(t, 3, 71, 'edge'); await seed(t, 3, 80, 'old');
    const n = await call(pools.worker, new Date(Date.now() + 10 * H), 1000); // cutoff in the future
    expect(n).toBeGreaterThanOrEqual(3);
    const keys = await keysOf(t.organizationId);
    expect(keys.filter((k) => k.startsWith('old'))).toHaveLength(0);
    expect(keys.filter((k) => k.startsWith('young'))).toHaveLength(3);
    expect(keys.filter((k) => k.startsWith('edge'))).toHaveLength(3);
  });
});

describe('purge semantics', () => {
  it('deletes rows older than the cutoff and keeps younger ones (cutoff injected)', async () => {
    const t = await tenant('cut');
    await seed(t, 4, 200, 'a'); await seed(t, 4, 100, 'b'); await seed(t, 4, 75, 'c'); await seed(t, 4, 5, 'd');
    const r = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 1000, sleepMs: 0 });
    expect(r.deleted).toBeGreaterThanOrEqual(8);
    const keys = await keysOf(t.organizationId);
    expect(keys.filter((k) => k.startsWith('a-') || k.startsWith('b-'))).toHaveLength(0);
    expect(keys.filter((k) => k.startsWith('c-'))).toHaveLength(4);
    expect(keys.filter((k) => k.startsWith('d-'))).toHaveLength(4);
    const again = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), sleepMs: 0 }); // idempotent
    expect(again.deleted).toBe(0);
    expect(await keysOf(t.organizationId)).toHaveLength(8);
  });

  it('batching: everything is deleted over multiple calls, honoring the batch size and the per-run cap', async () => {
    await drainAll();
    const t = await tenant('batch');
    await seed(t, 25, 100, 'x'); await seed(t, 3, 2, 'fresh');
    expect(await call(pools.worker, ago(90), 10)).toBe(10);
    expect(await call(pools.worker, ago(90), 10)).toBe(10);
    expect(await call(pools.worker, ago(90), 10)).toBe(5);
    expect(await call(pools.worker, ago(90), 10)).toBe(0);
    expect(await keysOf(t.organizationId)).toHaveLength(3);

    await seed(t, 25, 100, 'y');
    const sleeps: number[] = [];
    const capped = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 10, maxBatches: 2, sleepMs: 7, sleep: async (ms) => { sleeps.push(ms); } });
    expect(capped).toMatchObject({ deleted: 20, batches: 2, capped: true });
    expect(sleeps).toEqual([7, 7]);
    const rest = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 10, sleepMs: 0 });
    expect(rest).toMatchObject({ deleted: 5, batches: 1, capped: false });

    const t0 = Date.now();
    await seed(t, 20_000, 100, 'big');
    const t1 = Date.now();
    const big = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 5000, sleepMs: 0 });
    timings.push(`purge 20000 rows in batches of 5000: ${Date.now() - t1} ms (${big.batches} batches incl. final empty-ish; seed ${t1 - t0} ms)`);
    expect(big.deleted).toBe(20_000);
    expect(await keysOf(t.organizationId)).toHaveLength(3);
  });

  it('rejects invalid batch sizes', async () => {
    await expect(call(pools.worker, ago(100), 0)).rejects.toThrow(/p_batch/);
    await expect(call(pools.worker, ago(100), 50_001)).rejects.toThrow(/p_batch/);
  });

  it('concurrent purgers never deadlock or double count', async () => {
    await drainAll();
    const t = await tenant('twin');
    await seed(t, 6000, 100, 'p');
    const t0 = Date.now();
    const run = () => runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 500, sleepMs: 0 });
    const [a, b, c] = await Promise.all([run(), run(), run()]);
    timings.push(`3 concurrent purgers over 6000 rows: ${Date.now() - t0} ms (deleted ${a.deleted}/${b.deleted}/${c.deleted})`);
    expect(a.deleted + b.deleted + c.deleted).toBe(6000); // each row deleted exactly once
    expect(await keysOf(t.organizationId)).toHaveLength(0);
  });

  it('has the created_at index for the candidate scan', async () => {
    const r = await pools.owner.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'ingest_idempotency' AND indexname = 'ingest_idempotency_created_at'`);
    expect(r.rows[0].indexdef).toMatch(/\(created_at\)/);
  });
});

describe('privileges (no BYPASSRLS, no widening)', () => {
  it('nexus_app cannot execute the function and cannot DELETE', async () => {
    await expect(appPool.query('SELECT public.purge_ingest_idempotency(now(), 10)')).rejects.toMatchObject({ code: '42501' });
    const t = await tenant('privapp');
    await seed(t, 1, 100, 'z');
    await expect(withTenant(appDb, t.organizationId, (tx) => tx.execute(sql`DELETE FROM ingest_idempotency`))).rejects.toThrow();
    expect(await keysOf(t.organizationId)).toHaveLength(1);
  });

  it('nexus_worker cannot DELETE or UPDATE directly (with or without tenant context); only the intended roles can execute', async () => {
    const t = await tenant('privworker'); const other = await tenant('privother');
    await seed(t, 2, 100, 'w'); await seed(other, 2, 100, 'o');
    // DELETE exists for purge-organization only (0015/0016, task 3.17): a restrictive policy lets it pass for a soft-deleted organization, so a live one loses nothing
    expect((await withTenant(dbs.worker, t.organizationId, (tx) => tx.execute(sql`DELETE FROM ingest_idempotency`))).rowCount).toBe(0);
    expect((await pools.worker.query('DELETE FROM ingest_idempotency')).rowCount).toBe(0); // no tenant context: sees nothing, deletes nothing
    await expect(withTenant(dbs.worker, t.organizationId, (tx) => tx.execute(sql`UPDATE ingest_idempotency SET created_at = now()`))).rejects.toThrow();
    expect((await pools.worker.query('SELECT count(*)::int AS n FROM ingest_idempotency')).rows[0].n).toBe(0); // no context: sees nothing
    expect(await keysOf(t.organizationId)).toHaveLength(2);
    expect(await keysOf(other.organizationId)).toHaveLength(2);
    expect((await withTenant(dbs.worker, t.organizationId, (tx) => tx.execute(sql`SELECT 1 FROM ingest_idempotency WHERE organization_id = ${other.organizationId}`))).rows).toHaveLength(0);
    const acl = await pools.owner.query(`SELECT has_function_privilege('public', 'public.purge_ingest_idempotency(timestamptz,integer)', 'EXECUTE') AS pub,
      has_function_privilege('nexus_app', 'public.purge_ingest_idempotency(timestamptz,integer)', 'EXECUTE') AS app,
      has_function_privilege('nexus_worker', 'public.purge_ingest_idempotency(timestamptz,integer)', 'EXECUTE') AS worker,
      has_function_privilege('nexus_maint', 'public.purge_ingest_idempotency(timestamptz,integer)', 'EXECUTE') AS maint`);
    expect(acl.rows[0]).toEqual({ pub: false, app: false, worker: true, maint: false });
  });

  it('the definer is NOLOGIN/NOBYPASSRLS with narrow grants; the function is SECURITY DEFINER with a pinned search_path', async () => {
    const role = await pools.owner.query(`SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'nexus_definer'`);
    expect(role.rows[0]).toEqual({ rolcanlogin: false, rolbypassrls: false, rolsuper: false });
    const fn = await pools.owner.query(`SELECT prosecdef, proconfig, pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'purge_ingest_idempotency'`);
    expect(fn.rows[0].prosecdef).toBe(true);
    expect(fn.rows[0].owner).toBe('nexus_definer');
    expect(fn.rows[0].proconfig).toEqual(expect.arrayContaining(['search_path=pg_catalog, pg_temp']));
    const g = await pools.owner.query(`SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'nexus_definer' AND table_name = 'ingest_idempotency'`);
    expect(g.rows.map((r) => r.privilege_type)).toEqual(['DELETE']); // SELECT/UPDATE are column-level
    for (const tbl of ['ingest_requests', 'error_events', 'error_groups', 'projects']) {
      const r = await pools.owner.query(`SELECT has_table_privilege('nexus_definer', $1, 'SELECT') AS s, has_table_privilege('nexus_definer', $1, 'DELETE') AS d`, [tbl]);
      expect(r.rows[0], tbl).toEqual({ s: false, d: false });
    }
    const cols = await pools.owner.query(`SELECT column_name, privilege_type FROM information_schema.column_privileges WHERE grantee = 'nexus_definer' AND table_name = 'ingest_idempotency' AND privilege_type IN ('SELECT','UPDATE')`);
    expect(cols.rows.filter((r) => r.privilege_type === 'UPDATE').map((r) => r.column_name)).toEqual(['created_at']);
    expect(cols.rows.filter((r) => r.privilege_type === 'SELECT').map((r) => r.column_name).sort()).toEqual(['created_at', 'idempotency_key', 'organization_id', 'project_id']);
  });

  it('exposes no data (returns a count), never touches young rows, leaves the tenant policy intact', async () => {
    const t = await tenant('nodata');
    await seed(t, 2, 10, 'keep');
    const before = await keysOf(t.organizationId);
    await call(pools.worker, ago(0), 5000);
    expect(await keysOf(t.organizationId)).toEqual(before);
    const pol = await pools.owner.query(`SELECT policyname, cmd, roles::text AS roles FROM pg_policies WHERE tablename = 'ingest_idempotency'`);
    expect(pol.rows.filter((p) => p.roles.includes('nexus_definer')).map((p) => p.cmd).sort()).toEqual(['DELETE', 'SELECT', 'UPDATE']);
    expect(pol.rows.some((p) => p.policyname === 'tenant_isolation')).toBe(true);
  });
});

describe('behavior around the purge', () => {
  it('a retry of an unexpired key after the purge of OTHER keys still dedups; an expired-and-purged key is processed as NEW', async () => {
    const t = await tenant('retry');
    const live = `live-${randomUUID()}`; const stale = `stale-${randomUUID()}`;
    const body = { schema_version: 1, events: [event()] };
    const first = await post(api.url, { key: t.apiKey, body, idempotencyKey: live });
    const staleFirst = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: stale });
    expect([first.status, staleFirst.status]).toEqual([202, 202]);
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.execute(sql`UPDATE ingest_idempotency SET created_at = ${ago(100)}::timestamptz WHERE idempotency_key = ${stale}`));
    const r = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), sleepMs: 0 });
    expect(r.deleted).toBeGreaterThanOrEqual(1);
    const keys = await keysOf(t.organizationId);
    expect(keys).toContain(live); expect(keys).not.toContain(stale);

    const retryLive = await post(api.url, { key: t.apiKey, body, idempotencyKey: live });
    expect(retryLive.status).toBe(202);
    expect(retryLive.json).toMatchObject({ duplicate: true, request_id: first.json.request_id });

    // Purged key: processed as new (new request_id, new inbox row, no duplicate flag). Documented residual risk, ADR-004 3.5.
    const retryStale = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: stale });
    expect(retryStale.status).toBe(202);
    expect(retryStale.json.duplicate).toBeUndefined();
    expect(retryStale.json.request_id).not.toBe(staleFirst.json.request_id);
    expect((await inboxRows(t.organizationId)).length).toBe(3);
  });

  it('CONCURRENT INGESTION: purge loops while new requests are hammered; unexpired keys still dedup; no 202 lost or duplicated', async () => {
    await drainAll();
    const t = await tenant('hammer');
    await seed(t, 8000, 100, 'old'); // backlog for the purgers, same tenant, same table
    const protectedKeys = Array.from({ length: 5 }, (_, i) => `protected-${i}-${randomUUID()}`);
    const originals = new Map<string, string>();
    for (const k of protectedKeys) {
      const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: k });
      expect(r.status).toBe(202); originals.set(k, r.json.request_id);
    }

    let stop = false; let purgedTotal = 0; let purgeRuns = 0;
    const loop = async () => {
      while (!stop) {
        const r = await runIdempotencyPurge(pools.worker, { cutoff: ago(90), batchSize: 400, sleepMs: 0 });
        purgedTotal += r.deleted; purgeRuns++;
        await new Promise((res) => setTimeout(res, 5));
      }
    };
    const purgers = [loop(), loop()];

    const accepted: string[] = []; const failures: number[] = []; const dupViolations: string[] = [];
    const t0 = Date.now();
    const sender = async (w: number) => {
      for (let i = 0; i < 25; i++) {
        const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: `new-${w}-${i}-${randomUUID()}` });
        if (r.status === 202 && !r.json.duplicate) accepted.push(r.json.request_id); else failures.push(r.status);
        const k = protectedKeys[(w + i) % protectedKeys.length]!;
        const d = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] }, idempotencyKey: k });
        if (!(d.status === 202 && d.json.duplicate === true && d.json.request_id === originals.get(k))) dupViolations.push(`${k}:${d.status}:${d.json.request_id}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, (_, w) => sender(w)));
    stop = true; await Promise.all(purgers);
    timings.push(`concurrent ingestion: ${accepted.length} new 202 + ${accepted.length} dedup retries in ${Date.now() - t0} ms alongside 2 purge loops (${purgeRuns} runs, ${purgedTotal} rows purged)`);

    expect(failures).toEqual([]);
    expect(dupViolations).toEqual([]);
    expect(new Set(accepted).size).toBe(accepted.length);
    const inbox = (await inboxRows(t.organizationId)).map((r) => r.id);
    expect([...inbox].sort()).toEqual([...accepted, ...originals.values()].sort()); // every 202 has exactly one inbox row and vice versa
    const keys = await keysOf(t.organizationId);
    expect(keys.filter((k) => k.startsWith('old-'))).toHaveLength(0);
    expect(keys.filter((k) => k.startsWith('new-'))).toHaveLength(accepted.length);
    expect(protectedKeys.every((k) => keys.includes(k))).toBe(true);
    expect(purgedTotal).toBeGreaterThan(0);
  });
});
