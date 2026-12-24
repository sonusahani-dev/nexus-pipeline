// Task 3.18: upgrade path. A database that stopped at migration 0005 (the end of Phase 2.1) is seeded with rows representative of Phase 2 data
// (organizations incl. one soft-deleted, users incl. an unverified one with a pending credential, memberships, invitations, projects, keys, error groups
// and partitioned error events, ingest inbox rows, idempotency keys, audit log, quotas, usage). Then every later migration is applied by the real runner.
// Asserts: nothing lost or altered (row counts + content fingerprints of the Phase 2 columns), FORCE RLS on every tenant table, sane grants, the legacy
// lookup functions and runtime roles still work, and the upgraded structure equals a fresh install (no drift between the two paths).
// Works in temporary databases nexus_mig_test_*; the development database is never touched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { addDays, ensurePartitions, runMigrations, utcDay } from '../src/index.js';
import { assertSane, createTempDb, databaseExists, dropTempDb, inTenant, migrationFiles, schemaSnapshot, stageMigrations, tableCatalog, type TempDb } from './migrations-support.js';

let tmp: TempDb;
let fresh: TempDb;
let owner: pg.Pool;
const files = migrationFiles();
const phase2 = files.filter((f) => f.slice(0, 4) <= '0005');
const later = files.filter((f) => f.slice(0, 4) > '0005');

const A = randomUUID();
const B = randomUUID();
const ids = { u1: randomUUID(), u2: randomUUID(), u3: randomUUID(), pA: randomUUID(), pB: randomUUID(), eA: randomUUID(), eB: randomUUID(), sA: randomUUID(), sB: randomUUID(), gA: randomUUID(), gB: randomUUID(), kA: randomUUID(), kA2: randomUUID(), kB: randomUUID() };
const prefixA = `nxs_up_${randomBytes(6).toString('hex')}`;
const invTokenHash = randomBytes(32);

/** Phase 2 columns only (the columns that exist at 0005), so the fingerprint is comparable after later migrations add columns. */
const TABLES: Array<{ t: string; cols: string; scoped: boolean }> = [
  { t: 'organizations', cols: 'id, name, slug, created_at, deleted_at', scoped: true },
  { t: 'projects', cols: 'id, organization_id, name, slug, created_at, archived_at', scoped: true },
  { t: 'environments', cols: 'id, organization_id, project_id, name, created_at', scoped: true },
  { t: 'services', cols: 'id, organization_id, project_id, name, technology, metadata::text, first_seen_at, created_at', scoped: true },
  { t: 'api_keys', cols: "id, organization_id, project_id, environment_id, name, prefix, encode(secret_hash,'hex'), status, created_at, last_used_at, revoke_at, revoked_at", scoped: true },
  { t: 'error_groups', cols: 'id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, title, culprit, status, first_seen_at, last_seen_at, occurrence_count, created_at', scoped: true },
  { t: 'error_events', cols: 'id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, release, severity, type, message, handled, frames::text, trace_id, span_id, attributes::text, flags::text', scoped: true },
  { t: 'ingest_requests', cols: 'id, organization_id, project_id, environment_id, api_key_id, source, received_at, payload::text, payload_bytes, event_count, processed_at, process_attempts', scoped: true },
  { t: 'ingest_idempotency', cols: 'organization_id, project_id, idempotency_key, request_id, request_received_at, created_at', scoped: true },
  { t: 'organization_members', cols: 'id, organization_id, user_id, role, created_at', scoped: true },
  { t: 'invitations', cols: "id, organization_id, email, role, encode(token_hash,'hex'), invited_by, created_at, expires_at, accepted_at, accepted_by, revoked_at", scoped: true },
  { t: 'audit_logs', cols: 'id, organization_id, occurred_at, actor_type, actor_id, action, target_type, target_id, request_id, ip::text, user_agent, data::text', scoped: true },
  { t: 'quotas', cols: 'id, organization_id, project_id, events_per_second, burst, monthly_events, updated_at', scoped: true },
  { t: 'usage_counters', cols: 'organization_id, project_id, period, events_accepted, events_rejected, bytes_accepted, updated_at', scoped: true },
  { t: 'users', cols: 'id, email, email_verified_at, password_hash, name, created_at, disabled_at', scoped: false },
  { t: 'user_sessions', cols: "id, user_id, encode(token_hash,'hex'), created_at, last_seen_at, idle_expires_at, expires_at, revoked_at, user_agent, ip::text, last_org_id", scoped: false },
  { t: 'auth_tokens', cols: "id, user_id, kind, encode(token_hash,'hex'), expires_at, used_at, created_at, pending_password_hash, pending_name", scoped: false },
  { t: 'auth_events', cols: 'id, occurred_at, user_id, event, ip::text, user_agent, request_id, data::text', scoped: false },
  { t: 'auth_throttle', cols: 'key, failures, window_started_at, blocked_until', scoped: false },
];

async function fingerprint(pool: pg.Pool): Promise<Record<string, { n: number; h: string }>> {
  const out: Record<string, { n: number; h: string }> = {};
  // nexus_owner inherits nexus_definer (membership needed for ownership hand-over), whose SELECT-true policies (api_keys, invitations, organizations) therefore
  // also apply to the owner: filter by organization explicitly so the fingerprint is independent of that.
  const one = async (c: pg.Pool | pg.PoolClient, t: string, cols: string, where = 'true') =>
    (await c.query<{ n: number; h: string }>(`SELECT count(*)::int AS n, md5(coalesce(string_agg(r, '|' ORDER BY r), '')) AS h FROM (SELECT ROW(${cols})::text AS r FROM ${t} WHERE ${where}) s`)).rows[0]!;
  for (const { t, cols, scoped } of TABLES) {
    if (!scoped) { out[t] = await one(pool, t, cols); continue; }
    let n = 0; let h = '';
    for (const org of [A, B]) { const r = await inTenant(pool, org, (c) => one(c, t, cols, `${t === 'organizations' ? 'id' : 'organization_id'} = '${org}'`)); n += r.n; h += r.h; }
    out[t] = { n, h };
  }
  return out;
}

async function seed(pool: pg.Pool): Promise<void> {
  const u = ids;
  await pool.query(`INSERT INTO users (id, email, email_verified_at, password_hash, name) VALUES
    ($1, $4, now(), 'scrypt$legacy$hash-1', 'Ada'), ($2, $5, now(), 'scrypt$legacy$hash-2', 'Bo'), ($3, $6, NULL, NULL, 'Unverified')`,
    [u.u1, u.u2, u.u3, `ada-${A}@example.test`, `bo-${A}@example.test`, `un-${A}@example.test`]);
  await pool.query(`INSERT INTO user_sessions (id, user_id, token_hash, idle_expires_at, expires_at, user_agent, ip, last_org_id) VALUES ($1, $2, $3, now() + interval '1 day', now() + interval '7 days', 'ua', '203.0.113.9', $4)`,
    [randomUUID(), u.u1, randomBytes(32), A]);
  await pool.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, pending_password_hash, pending_name) VALUES ($1, $2, 'email_verify', $3, now() + interval '1 day', 'scrypt$pending$x', 'Unverified')`, [randomUUID(), u.u3, randomBytes(32)]);
  await pool.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'password_reset', $3, now() + interval '1 hour')`, [randomUUID(), u.u1, randomBytes(32)]);
  await pool.query(`INSERT INTO auth_events (id, user_id, event, ip, data) VALUES ($1, $2, 'login_success', '203.0.113.9', '{"k":"v"}'), ($3, NULL, 'login_failure', '203.0.113.10', '{}')`, [randomUUID(), u.u1, randomUUID()]);
  await pool.query(`INSERT INTO auth_throttle (key, failures) VALUES ('ip:203.0.113.10', 4)`);

  const day = utcDay(new Date());
  const [rA, rB, evA1, evA2, evA3, evB1] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await inTenant(pool, A, async (c) => {
    await c.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, 'Acme', $2)`, [A, `acme-${A}`]);
    await c.query(`INSERT INTO organization_members (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner'), ($4, $2, $5, 'viewer')`, [randomUUID(), A, u.u1, randomUUID(), u.u2]);
    await c.query(`INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, 'engineer', $4, $5, now() + interval '3 days')`, [randomUUID(), A, `invitee-${A}@example.test`, invTokenHash, u.u1]);
    await c.query(`INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Checkout', 'checkout')`, [u.pA, A]);
    await c.query(`INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1, $2, $3, 'production')`, [u.eA, A, u.pA]);
    await c.query(`INSERT INTO services (id, organization_id, project_id, name, technology, metadata) VALUES ($1, $2, $3, 'api', 'nodejs', '{"region":"eu"}')`, [u.sA, A, u.pA]);
    await c.query(`INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash, status) VALUES ($1, $2, $3, $4, 'live', $5, $6, 'active')`, [u.kA, A, u.pA, u.eA, prefixA, randomBytes(32)]);
    await c.query(`INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash, status, revoked_at) VALUES ($1, $2, $3, $4, 'old', $5, $6, 'revoked', now())`, [u.kA2, A, u.pA, u.eA, `nxs_up_${randomBytes(6).toString('hex')}`, randomBytes(32)]);
    await c.query(`INSERT INTO error_groups (id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, title, culprit, first_seen_at, last_seen_at, occurrence_count)
      VALUES ($1, $2, $3, $4, $5, 'fp-a', 'v1', 'TypeError', 'boom', 'pay.js', now() - interval '1 hour', now(), 3)`, [u.gA, A, u.pA, u.eA, u.sA]);
    await c.query(`INSERT INTO ingest_requests (id, organization_id, project_id, environment_id, api_key_id, source, received_at, payload, payload_bytes, event_count, processed_at) VALUES ($1, $2, $3, $4, $5, 'sdk', now(), '{"events":[]}', 14, 3, now())`, [rA, A, u.pA, u.eA, u.kA]);
    for (const e of [evA1, evA2, evA3]) {
      await c.query(`INSERT INTO error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type, message, handled, frames, flags)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now(), 'error', 'TypeError', 'boom', false, '[{"function":"pay"}]', ARRAY['clock_skew'])`, [e, A, u.pA, u.eA, u.sA, u.gA, randomUUID(), rA]);
    }
    await c.query(`INSERT INTO ingest_idempotency (organization_id, project_id, idempotency_key, request_id, request_received_at) VALUES ($1, $2, 'idem-1', $3, now())`, [A, u.pA, rA]);
    await c.query(`INSERT INTO audit_logs (id, organization_id, actor_type, actor_id, action, target_type, target_id, ip, data) VALUES ($1, $2, 'user', $3, 'project.create', 'project', $4, '203.0.113.9', '{"name":"Checkout"}'), ($5, $2, 'system', NULL, 'key.revoke', 'api_key', $6, NULL, '{}')`, [randomUUID(), A, u.u1, u.pA, randomUUID(), u.kA2]);
    await c.query(`INSERT INTO quotas (id, organization_id, project_id, events_per_second, burst, monthly_events) VALUES ($1, $2, NULL, 100, 400, 1000000)`, [randomUUID(), A]);
    await c.query(`INSERT INTO usage_counters (organization_id, project_id, period, events_accepted, bytes_accepted) VALUES ($1, $2, date_trunc('month', now())::date, 3, 14)`, [A, u.pA]);
  });
  await inTenant(pool, B, async (c) => {
    await c.query(`INSERT INTO organizations (id, name, slug, deleted_at) VALUES ($1, 'Globex (deleted)', $2, now())`, [B, `globex-${B}`]);
    await c.query(`INSERT INTO organization_members (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')`, [randomUUID(), B, u.u2]);
    await c.query(`INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Legacy', 'legacy')`, [u.pB, B]);
    await c.query(`INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1, $2, $3, 'staging')`, [u.eB, B, u.pB]);
    await c.query(`INSERT INTO services (id, organization_id, project_id, name) VALUES ($1, $2, $3, 'worker')`, [u.sB, B, u.pB]);
    await c.query(`INSERT INTO api_keys (id, organization_id, project_id, environment_id, name, prefix, secret_hash) VALUES ($1, $2, $3, $4, 'k', $5, $6)`, [u.kB, B, u.pB, u.eB, `nxs_up_${randomBytes(6).toString('hex')}`, randomBytes(32)]);
    await c.query(`INSERT INTO error_groups (id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, first_seen_at, last_seen_at, occurrence_count) VALUES ($1, $2, $3, $4, $5, 'fp-b', 'v1', 'Error', now(), now(), 1)`, [u.gB, B, u.pB, u.eB, u.sB]);
    await c.query(`INSERT INTO ingest_requests (id, organization_id, project_id, environment_id, api_key_id, source, received_at, payload, payload_bytes, event_count) VALUES ($1, $2, $3, $4, $5, 'api', now(), '{"events":[]}', 14, 1)`, [rB, B, u.pB, u.eB, u.kB]);
    await c.query(`INSERT INTO error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now(), 'error', 'Error')`, [evB1, B, u.pB, u.eB, u.sB, u.gB, randomUUID(), rB]);
    await c.query(`INSERT INTO audit_logs (id, organization_id, actor_type, action, data) VALUES ($1, $2, 'system', 'org.delete', '{}')`, [randomUUID(), B]);
  });
  void day;
}

beforeAll(async () => {
  tmp = await createTempDb();
  fresh = await createTempDb();
  owner = tmp.pool('nexus_owner');
}, 120_000);
afterAll(async () => {
  for (const d of [tmp, fresh]) {
    if (!d) continue;
    await dropTempDb(d.name);
    if (await databaseExists(d.name)) throw new Error(`temporary database ${d.name} was not dropped`);
  }
}, 120_000);

describe('upgrade path: 0005 -> latest', () => {
  let before: Awaited<ReturnType<typeof fingerprint>>;
  let upgrade: { applied: string[]; skipped: string[] };

  it('applies exactly migrations 0001-0005 first and the database is at the Phase 2.1 state', async () => {
    const stage = stageMigrations('0005');
    try {
      const r = await runMigrations(owner, stage.dir);
      expect(r.applied).toEqual(phase2);
    } finally { stage.cleanup(); }
    expect(phase2).toHaveLength(5);
    expect(later.length).toBeGreaterThanOrEqual(12);
    const names = (await tableCatalog(owner)).map((t) => t.name);
    expect(names).toContain('auth_tokens');
    expect(names).not.toContain('incidents');
    expect(names).not.toContain('rules');
  });

  it('seeds representative Phase 2 data (two organizations, one soft-deleted; users incl. an unverified one with a pending credential)', async () => {
    const maint = tmp.pool('nexus_maint');
    for (const parent of ['error_events', 'ingest_requests'] as const) {
      const r = await ensurePartitions(maint, { parent, fromDay: addDays(utcDay(new Date()), -2), days: 5 });
      expect(r.failed).toEqual([]);
    }
    await seed(owner);
    before = await fingerprint(owner);
    expect(before.organizations!.n).toBe(2);
    expect(before.error_events!.n).toBe(4);
    expect(before.users!.n).toBe(3);
    expect(before.audit_logs!.n).toBe(3);
    expect(Object.values(before).every((x) => x.n > 0)).toBe(true); // every Phase 2 table holds data
  });

  it('applies every later migration in order on top of that data (0006 .. latest), each recorded once', async () => {
    upgrade = await runMigrations(owner);
    expect(upgrade.skipped).toEqual(phase2);
    expect(upgrade.applied).toEqual(later);
    const rec = await owner.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY applied_at, name');
    expect(rec.rows.map((r) => r.name)).toEqual(files);
    expect((await runMigrations(owner)).applied).toEqual([]);
  });

  it('keeps every seeded row intact: identical counts and content fingerprints of the Phase 2 columns in every table', async () => {
    const after = await fingerprint(owner);
    for (const { t } of TABLES) expect(after[t], t).toEqual(before[t]);
  });

  it('new columns on legacy rows take their defaults (organizations.data_purged_at is NULL) and the new tables start empty', async () => {
    const col = await owner.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'organizations' AND column_name = 'data_purged_at'`);
    expect(col.rowCount).toBe(1);
    for (const org of [A, B]) {
      const purged = await inTenant(owner, org, async (c) => (await c.query('SELECT data_purged_at FROM organizations WHERE id = $1', [org])).rows.map((r) => r.data_purged_at));
      expect(purged).toEqual([null]);
      for (const t of ['incidents', 'rules', 'deployments', 'notification_channels', 'notification_deliveries', 'incident_counters', 'log_records', 'metric_points', 'service_dependencies']) {
        const n = await inTenant(owner, org, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
        expect(n, `${t} for ${org}`).toBe(0);
      }
    }
  });

  it('FORCE RLS on every tenant table and sane roles/grants after the upgrade', async () => {
    const r = await assertSane(owner);
    expect(r.tenantTables).toBeGreaterThanOrEqual(30);
    expect(r.globalTables.sort()).toEqual(['auth_events', 'auth_throttle', 'auth_tokens', 'schema_migrations', 'user_sessions', 'users']);
  });

  it('upgraded structure equals a fresh install of the latest migrations (no drift between the two paths)', async () => {
    const freshOwner = fresh.pool('nexus_owner');
    expect((await runMigrations(freshOwner)).applied).toEqual(files);
    const [a, b] = [await schemaSnapshot(owner), await schemaSnapshot(freshOwner)];
    for (const k of Object.keys(a)) expect(a[k], `snapshot section ${k}`).toEqual(b[k]);
  });

  it('legacy data still works through the runtime roles: RLS isolation, key and invitation lookup functions, worker update, audit append-only', async () => {
    const app = tmp.pool('nexus_app');
    const worker = tmp.pool('nexus_worker');
    // tenant isolation on seeded data
    expect((await app.query('SELECT count(*)::int AS n FROM projects')).rows[0].n).toBe(0); // no context: fail closed
    expect(await inTenant(app, A, async (c) => (await c.query('SELECT id FROM projects')).rows.map((r) => r.id))).toEqual([ids.pA]);
    expect(await inTenant(app, B, async (c) => (await c.query('SELECT id FROM error_groups WHERE id = $1', [ids.gA])).rowCount)).toBe(0);
    expect(await inTenant(app, A, async (c) => (await c.query('SELECT count(*)::int AS n FROM error_events')).rows[0].n)).toBe(3);
    // pre-tenant SECURITY DEFINER lookups of Phase 1/2 still resolve legacy credentials
    const key = await app.query('SELECT key_id, organization_id, status FROM auth_lookup_api_key($1)', [prefixA]);
    expect(key.rows).toEqual([{ key_id: ids.kA, organization_id: A, status: 'active' }]);
    const inv = await app.query('SELECT organization_id, role FROM auth_lookup_invitation($1)', [invTokenHash]);
    expect(inv.rows).toEqual([{ organization_id: A, role: 'engineer' }]);
    // the worker still updates legacy groups under their own tenant and only there
    expect(await inTenant(worker, A, async (c) => (await c.query('UPDATE error_groups SET occurrence_count = occurrence_count WHERE id = $1', [ids.gA])).rowCount)).toBe(1);
    expect(await inTenant(worker, B, async (c) => (await c.query('UPDATE error_groups SET occurrence_count = 99 WHERE id = $1', [ids.gA])).rowCount)).toBe(0);
    // a live organization cannot lose rows through the worker's new DELETE grant (restrictive policy), and audit_logs stays append-only
    expect(await inTenant(worker, A, async (c) => (await c.query('DELETE FROM error_groups')).rowCount ?? 0)).toBe(0);
    await expect(inTenant(owner, A, (c) => c.query(`UPDATE audit_logs SET action = 'tampered'`))).rejects.toMatchObject({ code: '42501' });
    await expect(inTenant(owner, A, (c) => c.query('DELETE FROM audit_logs'))).rejects.toMatchObject({ code: '42501' });
    // the soft-deleted legacy organization is reported as deleted by the purge-state function once retention elapsed semantics are applied (function exists and is tenant-bound)
    const st = await inTenant(worker, B, async (c) => (await c.query('SELECT org_deleted_in_context($1) AS d', [B])).rows[0].d);
    expect(st).toBe(true);
    expect(await inTenant(worker, A, async (c) => (await c.query('SELECT org_deleted_in_context($1) AS d', [A])).rows[0].d)).toBe(false);
    expect(await inTenant(worker, A, async (c) => (await c.query('SELECT org_deleted_in_context($1) AS d', [B])).rows[0].d)).toBe(false); // foreign id answers false
  });
});
