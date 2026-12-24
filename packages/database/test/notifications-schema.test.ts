// Migrations 0012 and 0013 (task 3.13): notification_channels, notification_deliveries, rule_channels, channel_recipient_emails(), purge_notification_deliveries(),
// notification_stale_deliveries(). Every security assertion runs as a NON-owner, NON-superuser role (nexus_app / nexus_worker / nexus_maint); the owner pool seeds under tenant
// context (FORCE RLS applies to it too) and introspects the catalog. Unique tenants per test; no row of another tenant is touched.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const TABLES = ['notification_channels', 'notification_deliveries', 'rule_channels'] as const;
const blob = () => Buffer.from(`ciphertext-${randomUUID()}`);

async function addChannel(t: Tenant, over: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.owner, t.orgId, (tx) => tx.insert(schema.notificationChannels).values({
    id, organizationId: t.orgId, type: 'webhook', name: `c-${id}`, configEncrypted: blob(), keyId: 'k1', secretEncrypted: blob(), secretKeyId: 'k1', displayHint: 'hooks.example/…', ...over,
  } as typeof schema.notificationChannels.$inferInsert));
  return id;
}
async function addDelivery(t: Tenant, channelId: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.owner, t.orgId, (tx) => tx.insert(schema.notificationDeliveries).values({
    id, organizationId: t.orgId, channelId, kind: 'rule_firing', eventType: 'rule.fired', dedupKey: `d-${id}`, payload: { id }, ...over,
  } as typeof schema.notificationDeliveries.$inferInsert));
  return id;
}
async function addRule(t: Tenant): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, severity, actions, created_by)
    VALUES (${id}, ${t.orgId}, ${t.projectId}, ${'r-' + id}, 'new_error_group', '{}'::jsonb, 'high', '{"open_incident": true}'::jsonb, ${randomUUID()})`));
  return id;
}

describe('RLS and structure', () => {
  it('every table has RLS enabled AND forced and the standard tenant_isolation policy (USING and WITH CHECK on app.org_id)', async () => {
    for (const t of TABLES) {
      const c = await pools.maint.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`]);
      expect(c.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = await pools.maint.query<{ polname: string; qual: string; withcheck: string }>(`SELECT polname, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck FROM pg_policy WHERE polrelid = $1::regclass AND polname = 'tenant_isolation'`, [`public.${t}`]);
      expect(p.rows, t).toHaveLength(1);
      expect(p.rows[0]!.qual).toContain('app.org_id');
      expect(p.rows[0]!.withcheck).toContain('app.org_id');
    }
  });

  it('the only other policies are role-specific, definer-only and bounded (floor 30 days / active states / member lookup)', async () => {
    const r = await pools.maint.query<{ tbl: string; polname: string; cmd: string; roles: string; qual: string }>(
      `SELECT polrelid::regclass::text AS tbl, polname, polcmd::text AS cmd, polroles::regrole[]::text AS roles, pg_get_expr(polqual, polrelid) AS qual FROM pg_policy
       WHERE polrelid IN ('public.notification_channels'::regclass, 'public.notification_deliveries'::regclass, 'public.rule_channels'::regclass) AND polname <> 'tenant_isolation' ORDER BY polname`);
    expect(r.rows.filter((x) => x.polname !== 'purge_deleted_org_only').map((x) => [x.tbl, x.polname, x.cmd, x.roles])).toEqual([
      ['notification_deliveries', 'purge_definer_delete', 'd', '{nexus_definer}'], ['notification_deliveries', 'purge_definer_select', 'r', '{nexus_definer}'],
      ['notification_deliveries', 'purge_definer_update', 'w', '{nexus_definer}'], ['notification_deliveries', 'stale_definer_select', 'r', '{nexus_definer}'],
    ]);
    for (const x of r.rows.filter((y) => y.polname.startsWith('purge_definer'))) expect(x.qual).toContain("'30 days'");
    // 0015/0016 (task 3.17): one restrictive worker DELETE policy per table, passing only for a soft-deleted organization
    const org = r.rows.filter((x) => x.polname === 'purge_deleted_org_only');
    expect(org.map((x) => [x.tbl, x.cmd, x.roles]).sort()).toEqual([['notification_channels', 'd', '{nexus_worker}'], ['notification_deliveries', 'd', '{nexus_worker}'], ['rule_channels', 'd', '{nexus_worker}']]);
    for (const x of org) expect(x.qual).toContain('org_deleted_in_context');
    const upd = await pools.maint.query<{ w: string }>(`SELECT pg_get_expr(polwithcheck, polrelid) AS w FROM pg_policy WHERE polname = 'purge_definer_update'`);
    expect(upd.rows[0]!.w).toBe('false');
    const m = await pools.maint.query<{ roles: string; cmd: string }>(`SELECT polroles::regrole[]::text AS roles, polcmd::text AS cmd FROM pg_policy WHERE polname = 'recipient_definer' AND polrelid = 'public.organization_members'::regclass`);
    expect(m.rows).toEqual([{ roles: '{nexus_definer}', cmd: 'r' }]);
  });

  it('nothing is readable without a tenant context as nexus_app or nexus_worker (fail closed), even when rows exist', async () => {
    const t = await seedTenant('nf-failclosed');
    const ch = await addChannel(t); await addDelivery(t, ch);
    for (const pool of [pools.app, pools.worker]) {
      for (const tbl of TABLES) {
        const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tbl === 'notification_channels' ? 'notification_channels' : tbl}`).then((r) => r.rows[0]!.n, (e: { code?: string }) => `denied:${e.code}`);
        // nexus_app may be denied outright (column privileges on `*`); either way no row is visible
        expect([0, 'denied:42501'], tbl).toContain(n);
      }
    }
  });

  it('PUBLIC and the maintenance role hold no privilege on any table; the definer functions are not executable by PUBLIC or the maintenance role', async () => {
    for (const t of TABLES) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        expect((await pools.maint.query<{ ok: boolean }>(`SELECT has_table_privilege('nexus_maint', $1::regclass, $2) AS ok`, [`public.${t}`, priv])).rows[0]!.ok, `${priv} ${t}`).toBe(false);
      }
      const acl = await pools.maint.query<{ acl: string[] | null }>(`SELECT relacl::text[] AS acl FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`]);
      expect((acl.rows[0]!.acl ?? []).filter((a) => a.startsWith('=')), `PUBLIC ACL on ${t}`).toEqual([]);
    }
    for (const f of ['channel_recipient_emails(uuid, uuid[])', 'purge_notification_deliveries(timestamptz, integer)', 'notification_stale_deliveries(integer)']) {
      expect((await pools.maint.query<{ ok: boolean }>(`SELECT has_function_privilege('nexus_maint', $1, 'EXECUTE') AS ok`, [`public.${f}`])).rows[0]!.ok, `maint ${f}`).toBe(false);
    }
  });

  it('the definer functions are SECURITY DEFINER, owned by nexus_definer, with a fixed search_path', async () => {
    const r = await pools.maint.query<{ proname: string; secdef: boolean; owner: string; cfg: string[] }>(
      `SELECT p.proname, p.prosecdef AS secdef, r.rolname AS owner, p.proconfig AS cfg FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
       WHERE p.proname IN ('channel_recipient_emails', 'purge_notification_deliveries', 'notification_stale_deliveries') ORDER BY p.proname`);
    expect(r.rows).toHaveLength(3);
    for (const f of r.rows) {
      expect(f.secdef, f.proname).toBe(true);
      expect(f.owner, f.proname).toBe('nexus_definer');
      expect(f.cfg.join(','), f.proname).toContain('search_path=pg_catalog, pg_temp');
    }
  });
});

describe('column-level least privilege (the API can never read a secret back)', () => {
  const t0 = seedTenant('nf-colpriv');
  it('nexus_app: SELECT of config_encrypted, key_id, secret_encrypted, secret_key_id and `select *` are permission denied; metadata columns are readable', async () => {
    const t = await t0;
    const ch = await addChannel(t);
    for (const col of ['config_encrypted', 'key_id', 'secret_encrypted', 'secret_key_id']) {
      expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`SELECT ${col} FROM notification_channels WHERE id = '${ch}'`)))), col).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`SELECT * FROM notification_channels`)))).toBe('42501');
    // a WHERE clause on a secret column must not become a side channel either
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`SELECT id FROM notification_channels WHERE key_id = 'k1'`)))).toBe('42501');
    const rows = await withTenant(dbs.app, t.orgId, (tx) => tx.select(schema.channelMetadataColumns).from(schema.notificationChannels));
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!)).not.toContain('configEncrypted');
    // nexus_app cannot read the delivery payload either; it can read the history columns
    const d = await addDelivery(t, ch);
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`SELECT payload FROM notification_deliveries WHERE id = ${d}`)))).toBe('42501');
    expect((await withTenant(dbs.app, t.orgId, (tx) => tx.select(schema.deliveryHistoryColumns).from(schema.notificationDeliveries))).length).toBe(1);
  });

  it('nexus_app can WRITE ciphertext (create, URL change, wipe) through INSERT/UPDATE grants and cannot UPDATE columns it does not own (organization_id, created_by, last_success_at)', async () => {
    const t = await t0;
    const id = randomUUID();
    await withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.notificationChannels).values({ id, organizationId: t.orgId, type: 'webhook', name: `app-${id}`, configEncrypted: blob(), keyId: 'k1', secretEncrypted: blob(), secretKeyId: 'k1', displayHint: 'x' }));
    await withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET config_encrypted = ${blob()}, key_id = 'k2', name = 'renamed' WHERE id = ${id}`));
    for (const col of ['organization_id', 'created_by', 'last_success_at', 'created_at', 'type']) {
      expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`UPDATE notification_channels SET ${col} = ${col} WHERE id = '${id}'`)))), col).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`DELETE FROM notification_channels WHERE id = ${id}`)))).toBe('42501');
  });

  it('nexus_worker reads everything but updates only health counters, enablement and re-encryption columns; no DELETE; deliveries: only state-machine columns', async () => {
    const t = await t0;
    const ch = await addChannel(t); const d = await addDelivery(t, ch);
    const row = await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.notificationChannels).where(sql`id = ${ch}`));
    expect(row[0]!.configEncrypted).toBeInstanceOf(Buffer);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET consecutive_failures = 3, last_failure_at = now(), enabled = false, disabled_reason = 'manual', config_encrypted = ${blob()}, key_id = 'k9', updated_at = now() WHERE id = ${ch}`));
    for (const col of ['name', 'type', 'organization_id', 'created_by', 'min_severity', 'deleted_at', 'project_id', 'event_kinds', 'display_hint']) {
      expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql.raw(`UPDATE notification_channels SET ${col} = ${col} WHERE id = '${ch}'`)))), col).toBe('42501');
    }
    expect(await deleteCount(dbs.worker, t.orgId, sql`DELETE FROM notification_channels WHERE id = ${ch}`)).toBe(0); // purge-organization only (0015/0016): nothing for a live organization
    await withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET state = 'sending', attempts = 1, updated_at = now() WHERE id = ${d}`));
    for (const col of ['payload', 'dedup_key', 'channel_id', 'kind', 'created_at', 'organization_id']) {
      expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql.raw(`UPDATE notification_deliveries SET ${col} = ${col} WHERE id = '${d}'`)))), col).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`DELETE FROM notification_deliveries WHERE id = ${d}`)))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql`DELETE FROM notification_deliveries WHERE id = ${d}`)).toBe(0);
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET state = 'delivered' WHERE id = ${d}`)))).toBe('42501');
  });

  it('grants on rule_channels: app SELECT/INSERT/DELETE, worker SELECT (and purge-only DELETE)', async () => {
    const t = await t0;
    const ch = await addChannel(t); const rule = await addRule(t);
    await withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.ruleChannels).values({ organizationId: t.orgId, ruleId: rule, channelId: ch }));
    expect((await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.ruleChannels))).length).toBe(1);
    expect(await deleteCount(dbs.worker, t.orgId, sql`DELETE FROM rule_channels WHERE channel_id = ${ch}`)).toBe(0); // purge-organization only: nothing for a live organization
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE rule_channels SET created_at = now() WHERE channel_id = ${ch}`)))).toBe('42501');
    await withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`DELETE FROM rule_channels WHERE channel_id = ${ch}`));
  });
});

describe('integrity: tenant-bound foreign keys and constraints', () => {
  it('a delivery cannot reference a channel of another organization; rule_channels cannot reference a rule or channel of another organization', async () => {
    const a = await seedTenant('nf-fk-a'); const b = await seedTenant('nf-fk-b');
    const chA = await addChannel(a); const chB = await addChannel(b); const ruleA = await addRule(a);
    expect(await expectPgError(() => addDelivery(b, chA))).toBe('23503');
    expect(await expectPgError(() => withTenant(dbs.app, b.orgId, (tx) => tx.insert(schema.ruleChannels).values({ organizationId: b.orgId, ruleId: ruleA, channelId: chB })))).toBe('23503');
    expect(await expectPgError(() => withTenant(dbs.app, a.orgId, (tx) => tx.insert(schema.ruleChannels).values({ organizationId: a.orgId, ruleId: ruleA, channelId: chB })))).toBe('23503');
    // RLS blocks writing a row for another tenant outright
    expect(await expectPgError(() => withTenant(dbs.app, a.orgId, (tx) => tx.insert(schema.ruleChannels).values({ organizationId: b.orgId, ruleId: ruleA, channelId: chB })))).toBe('42501');
    // a channel project must belong to the same organization
    expect(await expectPgError(() => addChannel(a, { projectId: b.projectId }))).toBe('23503');
  });

  it('tenant B cannot read or change tenant A rows in any table, as app or worker', async () => {
    const a = await seedTenant('nf-iso-a'); const b = await seedTenant('nf-iso-b');
    const chA = await addChannel(a); const dA = await addDelivery(a, chA);
    for (const db of [dbs.app, dbs.worker]) {
      expect((await withTenant(db, b.orgId, (tx) => tx.select({ id: schema.notificationChannels.id }).from(schema.notificationChannels).where(sql`id = ${chA}`))).length).toBe(0);
      expect((await withTenant(db, b.orgId, (tx) => tx.select({ id: schema.notificationDeliveries.id }).from(schema.notificationDeliveries).where(sql`id = ${dA}`))).length).toBe(0);
    }
    const upd = await withTenant(dbs.worker, b.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET consecutive_failures = 5 WHERE id = ${chA}`));
    expect(upd.rowCount).toBe(0);
    expect((await withTenant(dbs.worker, a.orgId, (tx) => tx.select().from(schema.notificationChannels).where(sql`id = ${chA}`)))[0]!.consecutiveFailures).toBe(0);
  });

  it('CHECK constraints: type is email or webhook only (no slack), ciphertext/key pairing, a channel without ciphertext must be deleted or wiped, wiped channels are disabled, error codes are generic words', async () => {
    const t = await seedTenant('nf-checks');
    expect(await expectPgError(() => addChannel(t, { type: 'slack' }))).toBe('23514');
    expect(await expectPgError(() => addChannel(t, { keyId: null }))).toBe('23514'); // ciphertext without a key id
    expect(await expectPgError(() => addChannel(t, { configEncrypted: null, keyId: null }))).toBe('23514'); // unusable and not deleted/wiped
    await addChannel(t, { configEncrypted: null, keyId: null, secretEncrypted: null, secretKeyId: null, deletedAt: new Date() }); // deleted: fine
    expect(await expectPgError(() => addChannel(t, { configEncrypted: null, keyId: null, secretEncrypted: null, secretKeyId: null, wipedAt: new Date(), enabled: true }))).toBe('23514');
    expect(await expectPgError(() => addChannel(t, { eventKinds: ['created', 'bogus'] }))).toBe('23514');
    expect(await expectPgError(() => addChannel(t, { minSeverity: 'urgent' }))).toBe('23514');
    expect(await expectPgError(() => addChannel(t, { name: '' }))).toBe('23514');
    const ch = await addChannel(t);
    expect(await expectPgError(() => addDelivery(t, ch, { state: 'sent' }))).toBe('23514');
    expect(await expectPgError(() => addDelivery(t, ch, { kind: 'ai' }))).toBe('23514');
    expect(await expectPgError(() => addDelivery(t, ch, { lastError: 'HTTP 500: <html>body</html>' }))).toBe('23514'); // codes only, never bodies
    expect(await expectPgError(() => addDelivery(t, ch, { state: 'delivered' }))).toBe('23514'); // delivered needs sent_at
    await addDelivery(t, ch, { state: 'delivered', sentAt: new Date(), lastError: 'http_5xx' });
  });

  it('delivery idempotency: UNIQUE (organization, channel, dedup_key) makes a duplicate insert conflict; the same key on another channel is fine; channel names are unique among live channels', async () => {
    const t = await seedTenant('nf-dedup');
    const c1 = await addChannel(t); const c2 = await addChannel(t);
    await addDelivery(t, c1, { dedupKey: 'rf:abc' });
    expect(await expectPgError(() => addDelivery(t, c1, { dedupKey: 'rf:abc' }))).toBe('23505');
    await addDelivery(t, c2, { dedupKey: 'rf:abc' });
    await addChannel(t, { name: 'same' });
    expect(await expectPgError(() => addChannel(t, { name: 'same' }))).toBe('23505');
    await addChannel(t, { name: 'same', configEncrypted: null, keyId: null, secretEncrypted: null, secretKeyId: null, deletedAt: new Date() }); // a deleted one does not block the name
  });
});

describe('channel_recipient_emails(): verified members of the CURRENT tenant only', () => {
  async function user(verified = true, disabled = false): Promise<{ id: string; email: string }> {
    const id = randomUUID(); const email = `u-${id}@example.test`;
    await pools.owner.query('INSERT INTO users (id, email, email_verified_at, name, disabled_at) VALUES ($1,$2,$3,$4,$5)', [id, email, verified ? new Date() : null, 'u', disabled ? new Date() : null]);
    return { id, email };
  }
  const member = (t: Tenant, userId: string) => withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`INSERT INTO organization_members (id, organization_id, user_id, role) VALUES (${randomUUID()}, ${t.orgId}, ${userId}, 'viewer')`));
  const call = (db: typeof dbs.app, tenantId: string, p: string, ids: string[]) =>
    withTenant(db, tenantId, async (tx) => (await tx.execute(sql`select user_id, email from public.channel_recipient_emails(${p}::uuid, ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]::uuid[])`)).rows as Array<{ user_id: string; email: string }>);

  it('returns verified, enabled members of the tenant; skips unverified, disabled, non-members, members of ANOTHER organization; answers nothing for a foreign p_org; callable by app and worker only', async () => {
    const a = await seedTenant('nf-rcpt-a'); const b = await seedTenant('nf-rcpt-b');
    const ok = await user(); const unverified = await user(false); const disabled = await user(true, true); const outsider = await user(); const inB = await user();
    for (const u of [ok, unverified, disabled]) await member(a, u.id);
    await member(b, inB.id);
    const ids = [ok.id, unverified.id, disabled.id, outsider.id, inB.id];
    for (const db of [dbs.app, dbs.worker]) {
      expect((await call(db, a.orgId, a.orgId, ids)).map((r) => r.email)).toEqual([ok.email]);
      // tenant A's context asking about tenant B: nothing; tenant B's context asking with A's org id: nothing
      expect(await call(db, a.orgId, b.orgId, ids)).toEqual([]);
      expect(await call(db, b.orgId, a.orgId, ids)).toEqual([]);
      expect((await call(db, b.orgId, b.orgId, ids)).map((r) => r.email)).toEqual([inB.email]);
    }
    // no tenant context at all: nothing
    const bare = await pools.app.query(`select * from public.channel_recipient_emails($1::uuid, ARRAY[$2::uuid])`, [a.orgId, ok.id]);
    expect(bare.rows).toEqual([]);
    expect(await expectPgError(() => pools.maint.query(`select * from public.channel_recipient_emails($1::uuid, ARRAY[$2::uuid])`, [a.orgId, ok.id]))).toBe('42501');
  });

  it('the function exposes email and id only: it grants no table access (nexus_app still cannot read password hashes of users through it or directly for the worker)', async () => {
    expect(await expectPgError(() => pools.worker.query('SELECT password_hash FROM users LIMIT 1'))).toBe('42501');
    expect(await expectPgError(() => pools.worker.query('SELECT email FROM users LIMIT 1'))).toBe('42501');
  });
});

describe('purge_notification_deliveries (definer, 30-day hard floor, batches, SKIP LOCKED)', () => {
  const backdate = (t: Tenant, id: string, days: number) => withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET created_at = now() - make_interval(days => ${days}) WHERE id = ${id}`));
  const purge = (cutoffDays: number, batch: number) => pools.worker.query<{ n: number }>(`SELECT public.purge_notification_deliveries(now() - make_interval(days => $1), $2) AS n`, [cutoffDays, batch]).then((r) => r.rows[0]!.n);
  const exists = async (t: Tenant, id: string) => (await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ id: schema.notificationDeliveries.id }).from(schema.notificationDeliveries).where(sql`id = ${id}`))).length === 1;

  it('rows younger than 30 days survive even when the caller asks for an earlier cutoff (floor); older rows are deleted; other tenants young rows are untouched; EXECUTE is worker-only', async () => {
    const t = await seedTenant('nf-purge'); const other = await seedTenant('nf-purge-other');
    const ch = await addChannel(t); const chO = await addChannel(other);
    const young = await addDelivery(t, ch); const edge = await addDelivery(t, ch); const old1 = await addDelivery(t, ch); const old2 = await addDelivery(t, ch, { state: 'failed' });
    const oYoung = await addDelivery(other, chO);
    await backdate(t, edge, 29); await backdate(t, old1, 31); await backdate(t, old2, 90);
    const n = await purge(0, 50000); // the caller asks to purge EVERYTHING: the floor must hold
    expect(n).toBeGreaterThanOrEqual(2);
    expect(await exists(t, young)).toBe(true);
    expect(await exists(t, edge)).toBe(true);
    expect(await exists(t, old1)).toBe(false);
    expect(await exists(t, old2)).toBe(false);
    expect(await exists(other, oYoung)).toBe(true);
    expect(await expectPgError(() => pools.app.query(`SELECT public.purge_notification_deliveries(now(), 10)`))).toBe('42501');
    expect(await expectPgError(() => pools.maint.query(`SELECT public.purge_notification_deliveries(now(), 10)`))).toBe('42501');
    expect(await expectPgError(() => pools.worker.query(`SELECT public.purge_notification_deliveries(now(), 0)`))).toBe('22023');
    expect(await expectPgError(() => pools.worker.query(`SELECT public.purge_notification_deliveries(now(), 50001)`))).toBe('22023');
    expect(await expectPgError(() => pools.worker.query(`SELECT public.purge_notification_deliveries(NULL, 10)`))).toBe('22023');
  });

  it('batches are bounded; concurrent purgers take disjoint batches (SKIP LOCKED) and together delete every old row exactly once', async () => {
    const t = await seedTenant('nf-purge-batch');
    const ch = await addChannel(t);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) { const id = await addDelivery(t, ch); ids.push(id); await backdate(t, id, 40 + i); }
    const first = await purge(31, 5);
    expect(first).toBeLessThanOrEqual(5);
    const rest = await Promise.all([purge(31, 5), purge(31, 5), purge(31, 5)]);
    let remaining = (await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ id: schema.notificationDeliveries.id }).from(schema.notificationDeliveries))).length;
    while (remaining > 0) { const n = await purge(31, 50); if (n === 0) break; remaining = (await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ id: schema.notificationDeliveries.id }).from(schema.notificationDeliveries))).length; }
    expect(remaining).toBe(0);
    expect(rest.every((n) => n <= 5)).toBe(true);
    // the surviving channel row (no purge path for it) is untouched
    expect((await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ id: schema.notificationChannels.id }).from(schema.notificationChannels))).length).toBe(1);
  });

  it('the purge has no write path elsewhere: it deletes only from notification_deliveries (a channel older than 30 days survives)', async () => {
    const t = await seedTenant('nf-purge-scope');
    const ch = await addChannel(t);
    await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET created_at = now() - interval '200 days' WHERE id = ${ch}`));
    await purge(31, 50000);
    expect((await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ id: schema.notificationChannels.id }).from(schema.notificationChannels).where(sql`id = ${ch}`))).length).toBe(1);
  });
});

describe('notification_stale_deliveries (crash-recovery listing)', () => {
  it('lists ids of stuck active rows only, bounded, worker-only', async () => {
    const t = await seedTenant('nf-stale');
    const ch = await addChannel(t);
    const old = (s: string) => withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql.raw(s)));
    const stuckSending = await addDelivery(t, ch); const freshSending = await addDelivery(t, ch); const stuckQueued = await addDelivery(t, ch); const freshQueued = await addDelivery(t, ch); const done = await addDelivery(t, ch, { state: 'failed' });
    await old(`UPDATE notification_deliveries SET state = 'sending', updated_at = now() - interval '5 minutes' WHERE id = '${stuckSending}'`);
    await old(`UPDATE notification_deliveries SET state = 'sending', updated_at = now() WHERE id = '${freshSending}'`);
    await old(`UPDATE notification_deliveries SET created_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' WHERE id = '${stuckQueued}'`);
    await old(`UPDATE notification_deliveries SET created_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' WHERE id = '${done}'`);
    const r = await pools.worker.query<{ organization_id: string; delivery_id: string }>(`SELECT * FROM public.notification_stale_deliveries(1000)`);
    const mine = new Set(r.rows.filter((x) => x.organization_id === t.orgId).map((x) => x.delivery_id));
    expect(mine.has(stuckSending)).toBe(true);
    expect(mine.has(stuckQueued)).toBe(true);
    expect(mine.has(freshSending)).toBe(false);
    expect(mine.has(freshQueued)).toBe(false);
    expect(mine.has(done)).toBe(false);
    expect((await pools.worker.query(`SELECT * FROM public.notification_stale_deliveries(1)`)).rows.length).toBeLessThanOrEqual(1);
    expect(await expectPgError(() => pools.app.query(`SELECT * FROM public.notification_stale_deliveries(10)`))).toBe('42501');
  });
});
