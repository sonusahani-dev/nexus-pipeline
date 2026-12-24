// S-3: Drizzle + PostgreSQL RLS validation. Every assertion runs as a NON-owner, NON-superuser role
// unless a test explicitly demonstrates why that matters (marked "control").
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sql, eq } from 'drizzle-orm';
import { pgTable, uuid, text, timestamp } from 'drizzle-orm/pg-core';
import { pool, pgErrCode } from '../lib/config.mjs';
import { makeDb, withTenant, withUser, withTenantAndUser } from '../lib/tenant.mjs';
import { setupS3, DB } from './setup.mjs';

const uuidv = () => crypto.randomUUID();

// Drizzle table definitions (query-builder path must obey RLS too)
const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
});
const errorEvents = pgTable('error_events', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  projectId: uuid('project_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  message: text('message'),
});

const A = { org: uuidv(), user: uuidv(), project: uuidv(), key: uuidv(), prefix: 'pfxA0001' };
const B = { org: uuidv(), user: uuidv(), project: uuidv(), key: uuidv(), prefix: 'pfxB0001' };
const U_BOTH = uuidv(); // user who is a member of both orgs

let appPool, workerPool, ownerPool, systemPool, app, worker;

async function expectDenied(fn, label) {
  let err;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, `${label}: expected an error but statement succeeded`);
  return err;
}

describe('S-3 RLS (non-owner roles)', () => {
  before(async () => {
    await setupS3();
    appPool = pool('nexus_app', DB, { max: 10 });
    workerPool = pool('nexus_worker', DB, { max: 5 });
    ownerPool = pool('nexus_owner', DB, { max: 2 });
    systemPool = pool('nexus_system', DB, { max: 2 });
    app = makeDb(appPool);
    worker = makeDb(workerPool);

    // Seed THROUGH the app role: also proves WITH CHECK allows legitimate tenant writes.
    for (const t of [A, B]) {
      await app.execute(sql`insert into users (id, email) values (${t.user}, ${t.prefix + '@x.test'})`);
    }
    await app.execute(sql`insert into users (id, email) values (${U_BOTH}, 'both@x.test')`);
    for (const [t, slug] of [[A, 'org-a'], [B, 'org-b']]) {
      await withTenant(app, t.org, async (tx) => {
        await tx.execute(sql`insert into organizations (id, name, slug) values (${t.org}, ${slug}, ${slug})`);
        await tx.execute(sql`insert into organization_members (id, organization_id, user_id, role) values (${uuidv()}, ${t.org}, ${t.user}, 'owner')`);
        await tx.execute(sql`insert into organization_members (id, organization_id, user_id, role) values (${uuidv()}, ${t.org}, ${U_BOTH}, 'engineer')`);
        await tx.insert(projects).values({ id: t.project, organizationId: t.org, name: 'p', slug: 'same-slug' });
        await tx.execute(sql`insert into api_keys (id, organization_id, project_id, prefix, secret_hash) values (${t.key}, ${t.org}, ${t.project}, ${t.prefix}, ${Buffer.from('hash-' + slug)})`);
        for (let i = 0; i < 3; i++) {
          await tx.insert(errorEvents).values({ id: uuidv(), organizationId: t.org, projectId: t.project, occurredAt: new Date(), message: `${slug} event ${i}` });
        }
      });
    }
  });

  after(async () => {
    await Promise.all([appPool, workerPool, ownerPool, systemPool].map((p) => p.end()));
  });

  it('precondition: runtime role is not superuser, not owner, not BYPASSRLS', async () => {
    const r = await appPool.query(`
      select current_user as u, r.rolsuper, r.rolbypassrls,
             (select tableowner from pg_tables where tablename='error_events') as owner
      from pg_roles r where r.rolname = current_user`);
    assert.equal(r.rows[0].u, 'nexus_app');
    assert.equal(r.rows[0].rolsuper, false);
    assert.equal(r.rows[0].rolbypassrls, false);
    assert.notEqual(r.rows[0].owner, 'nexus_app');
    const w = await workerPool.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`);
    assert.deepEqual(w.rows[0], { rolsuper: false, rolbypassrls: false });
  });

  it('fail closed: no tenant context returns zero rows on every tenant table', async () => {
    for (const t of ['projects', 'api_keys', 'error_events', 'organizations', 'organization_members']) {
      const r = await app.execute(sql.raw(`select count(*)::int as n from ${t}`));
      assert.equal(r.rows[0].n, 0, `${t} visible without context`);
    }
  });

  it('fail closed: write without context is rejected (WITH CHECK, SQLSTATE 42501)', async () => {
    const e = await expectDenied(
      () => app.insert(projects).values({ id: uuidv(), organizationId: A.org, name: 'x', slug: 'no-ctx' }),
      'insert without context');
    assert.equal(pgErrCode(e), '42501');
  });

  it('isolation: org A sees only A rows, org B only B rows (Drizzle query builder)', async () => {
    const a = await withTenant(app, A.org, (tx) => tx.select().from(errorEvents));
    const b = await withTenant(app, B.org, (tx) => tx.select().from(errorEvents));
    assert.equal(a.length, 3);
    assert.equal(b.length, 3);
    assert.ok(a.every((r) => r.organizationId === A.org));
    assert.ok(b.every((r) => r.organizationId === B.org));
  });

  it('cross-tenant read by id: A cannot see B project even with its exact id (404 semantics)', async () => {
    const rows = await withTenant(app, A.org, (tx) => tx.select().from(projects).where(eq(projects.id, B.project)));
    assert.equal(rows.length, 0);
  });

  it('cross-tenant write: UPDATE/DELETE of B rows under A affect 0 rows', async () => {
    const u = await withTenant(app, A.org, (tx) => tx.execute(sql`update projects set name='hacked' where id=${B.project}`));
    assert.equal(u.rowCount, 0);
    const d = await withTenant(app, A.org, (tx) => tx.execute(sql`delete from error_events where organization_id=${B.org}`));
    assert.equal(d.rowCount, 0);
    const check = await withTenant(app, B.org, (tx) => tx.select().from(projects).where(eq(projects.id, B.project)));
    assert.equal(check[0].name, 'p');
  });

  it('cross-tenant write: INSERT with organization_id = B under context A is rejected (42501)', async () => {
    const e = await expectDenied(
      () => withTenant(app, A.org, (tx) => tx.insert(projects).values({ id: uuidv(), organizationId: B.org, name: 'x', slug: 'evil' })),
      'cross-tenant insert');
    assert.equal(pgErrCode(e), '42501');
  });

  it('cross-tenant write: UPDATE that moves a row to org B is rejected (WITH CHECK)', async () => {
    const e = await expectDenied(
      () => withTenant(app, A.org, (tx) => tx.execute(sql`update projects set organization_id=${B.org} where id=${A.project}`)),
      'move row to other tenant');
    assert.ok(['42501', '23503'].includes(pgErrCode(e)), `unexpected code ${pgErrCode(e)}`);
  });

  it('composite FK blocks cross-tenant parent reference; simple FK (control) does not', async () => {
    // Correct design: (organization_id, project_id) composite FK
    const e = await expectDenied(
      () => withTenant(app, A.org, (tx) => tx.execute(sql`insert into error_events (id, organization_id, project_id, occurred_at, message) values (${uuidv()}, ${A.org}, ${B.project}, now(), 'x')`)),
      'composite FK');
    assert.equal(pgErrCode(e), '23503');
    // Control: simple FK on project_id lets tenant A reference B's project (RI checks bypass RLS)
    const id = uuidv();
    await withTenant(app, A.org, (tx) => tx.execute(sql`insert into bad_fk_events (id, organization_id, project_id, message) values (${id}, ${A.org}, ${B.project}, 'cross-tenant reference succeeded')`));
    const r = await withTenant(app, A.org, (tx) => tx.execute(sql`select project_id from bad_fk_events where id=${id}`));
    assert.equal(r.rows[0].project_id, B.project, 'control should demonstrate the leak that composite FKs prevent');
  });

  it('org-scoped uniques: same project slug in two orgs is fine (no existence oracle)', async () => {
    const a = await withTenant(app, A.org, (tx) => tx.select().from(projects).where(eq(projects.slug, 'same-slug')));
    const b = await withTenant(app, B.org, (tx) => tx.select().from(projects).where(eq(projects.slug, 'same-slug')));
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
  });

  it('context is transaction-local: no leak to next borrower of the SAME connection (pool max=1), incl. rollback', async () => {
    const single = pool('nexus_app', DB, { max: 1 });
    const db1 = makeDb(single);
    try {
      await withTenant(db1, A.org, (tx) => tx.select().from(projects));
      let r = await db1.execute(sql`select current_setting('app.org_id', true) as v, (select count(*)::int from projects) as n`);
      assert.ok(r.rows[0].v === '' || r.rows[0].v === null, `setting leaked: ${r.rows[0].v}`);
      assert.equal(r.rows[0].n, 0);
      // rollback path
      await expectDenied(() => withTenant(db1, B.org, async () => { throw new Error('boom'); }), 'rollback');
      r = await db1.execute(sql`select current_setting('app.org_id', true) as v, (select count(*)::int from projects) as n`);
      assert.ok(r.rows[0].v === '' || r.rows[0].v === null);
      assert.equal(r.rows[0].n, 0);
    } finally {
      await single.end();
    }
  });

  it('concurrency stress: 400 interleaved tenant transactions on a 5-connection pool never cross tenants', async () => {
    const small = pool('nexus_app', DB, { max: 5 });
    const dbs = makeDb(small);
    try {
      const jobs = Array.from({ length: 400 }, (_, i) => {
        const t = i % 2 === 0 ? A : B;
        return withTenant(dbs, t.org, async (tx) => {
          if (i % 7 === 0) await tx.execute(sql`select pg_sleep(0.002)`);
          const rows = await tx.select().from(errorEvents);
          return { want: t.org, rows };
        });
      });
      const results = await Promise.all(jobs);
      for (const r of results) {
        assert.equal(r.rows.length, 3);
        assert.ok(r.rows.every((x) => x.organizationId === r.want), 'cross-tenant row observed');
      }
    } finally {
      await small.end();
    }
  });

  it('injection/bad input: org id is a bind parameter; malformed value fails closed with an error, never injects', async () => {
    const evil = `${A.org}'; drop table projects; --`;
    const e = await expectDenied(() => withTenant(app, evil, (tx) => tx.select().from(projects)), 'malformed org id');
    assert.equal(pgErrCode(e), '22P02'); // invalid_text_representation (uuid cast)
    const still = await withTenant(app, A.org, (tx) => tx.select().from(projects));
    assert.equal(still.length, 1, 'projects table must still exist');
  });

  it('worker: nexus_worker with job-payload org context sees only that tenant; foreign row id is invisible (poison pattern)', async () => {
    const job = { organization_id: A.org, project_id: B.project }; // job referencing another tenant's row
    const rows = await withTenant(worker, job.organization_id, (tx) => tx.select().from(projects).where(eq(projects.id, job.project_id)));
    assert.equal(rows.length, 0, 'worker must treat invisible row as poison (no retry, DLQ)');
    const own = await withTenant(worker, A.org, (tx) => tx.select().from(errorEvents));
    assert.equal(own.length, 3);
  });

  it('control: superuser bypasses RLS (why superuser-only tests are meaningless)', async () => {
    const su = pool('superuser', DB, { max: 1 });
    try {
      const r = await su.query('select count(*)::int as n from error_events');
      assert.equal(r.rows[0].n, 6); // 3 + 3 seeded events, visible without any context
    } finally {
      await su.end();
    }
  });

  it('control: table owner is still subject to policies because of FORCE ROW LEVEL SECURITY', async () => {
    const r = await ownerPool.query('select count(*)::int as n from error_events');
    assert.equal(r.rows[0].n, 0);
  });

  it('control: nexus_system (BYPASSRLS) sees all tenants - restricted to maintenance by policy/lint, not by the database', async () => {
    const r = await systemPool.query('select count(distinct organization_id)::int as orgs from error_events');
    assert.equal(r.rows[0].orgs, 2);
  });

  it('policy recursion: user-context org listing works with no "infinite recursion" error; membership isolation holds', async () => {
    const orgs = await withUser(app, U_BOTH, (tx) => tx.execute(sql`select id from organizations order by slug`));
    assert.equal(orgs.rows.length, 2);
    const onlyA = await withUser(app, A.user, (tx) => tx.execute(sql`select id from organizations`));
    assert.equal(onlyA.rows.length, 1);
    assert.equal(onlyA.rows[0].id, A.org);
    const members = await withUser(app, A.user, (tx) => tx.execute(sql`select organization_id from organization_members`));
    assert.ok(members.rows.every((m) => m.organization_id === A.org), 'user A must see only own memberships');
    // user context alone must not expose tenant data
    const leak = await withUser(app, U_BOTH, (tx) => tx.execute(sql`select count(*)::int as n from projects`));
    assert.equal(leak.rows[0].n, 0);
    // tenant + user context together
    const both = await withTenantAndUser(app, A.org, A.user, (tx) => tx.execute(sql`select count(*)::int as n from organizations`));
    assert.equal(both.rows[0].n, 1);
  });

  it('partitioned table: parent policy applies on parent queries; direct partition access is denied by grants', async () => {
    await withTenant(app, A.org, (tx) => tx.execute(sql`insert into error_events_p (id, organization_id, project_id, occurred_at, message) values (${uuidv()}, ${A.org}, ${A.project}, '2026-11-17T10:00:00Z', 'pa')`));
    await withTenant(app, B.org, (tx) => tx.execute(sql`insert into error_events_p (id, organization_id, project_id, occurred_at, message) values (${uuidv()}, ${B.org}, ${B.project}, '2026-11-17T11:00:00Z', 'pb')`));
    const viaParent = await withTenant(app, A.org, (tx) => tx.execute(sql`select message from error_events_p`));
    assert.deepEqual(viaParent.rows.map((r) => r.message), ['pa']);
    const e = await expectDenied(() => withTenant(app, A.org, (tx) => tx.execute(sql`select * from error_events_p_2026_11_17`)), 'direct partition');
    assert.equal(pgErrCode(e), '42501');
  });

  it('control: a partition granted directly WITHOUT its own RLS leaks across tenants (ADR-003 3.3 requirement proven necessary)', async () => {
    // Insert into the leaky partition through the system role (maintenance), then read as tenant A.
    await systemPool.query(`insert into error_events_p (id, organization_id, project_id, occurred_at, message) values ('${uuidv()}', '${B.org}', '${B.project}', '2026-11-19T10:00:00Z', 'tenant B secret')`).catch(async () => {
      // nexus_system has no INSERT grant; use owner path with BYPASS via superuser for this control only
      const su = pool('superuser', DB, { max: 1 });
      await su.query(`insert into error_events_p (id, organization_id, project_id, occurred_at, message) values ('${uuidv()}', '${B.org}', '${B.project}', '2026-11-19T10:00:00Z', 'tenant B secret')`);
      await su.end();
    });
    const r = await withTenant(app, A.org, (tx) => tx.execute(sql`select message from error_events_p_leaky`));
    assert.equal(r.rows.length, 1, 'leaky partition exposes tenant B row to tenant A');
    // ... but the same row is hidden when read through the parent
    const viaParent = await withTenant(app, A.org, (tx) => tx.execute(sql`select message from error_events_p where occurred_at >= '2026-11-19'`));
    assert.equal(viaParent.rows.length, 0);
  });

  it('SECURITY DEFINER lookup, variant A (owned by nexus_owner under FORCE RLS, no lookup policy): returns NOTHING without context -> ADR-003 3.4 as written does not work', async () => {
    // Note: with the variant-B policy present, nexus_owner is a member of nexus_definer, so the role-specific
    // policy also applies to it (see next test). Drop the policy to evaluate variant A in isolation.
    await ownerPool.query('drop policy auth_lookup_definer on api_keys');
    try {
      const r = await appPool.query('select * from auth_lookup_owner($1)', [A.prefix]);
      assert.equal(r.rows.length, 0);
    } finally {
      await ownerPool.query('create policy auth_lookup_definer on api_keys for select to nexus_definer using (true)');
    }
  });

  it('side effect: because nexus_owner is a member of nexus_definer (needed for ALTER FUNCTION OWNER without superuser), the lookup policy also applies to the owner', async () => {
    const r = await ownerPool.query('select count(*)::int as n from api_keys');
    assert.equal(r.rows[0].n, 2, 'owner can read api_keys rows via inherited role-specific policy (migration role only; documented)');
  });

  it('SECURITY DEFINER lookup, variant B (owned by NOLOGIN nexus_definer + role-specific SELECT policy): works pre-tenant and returns only minimal columns', async () => {
    const r = await appPool.query('select * from auth_lookup($1)', [A.prefix]);
    assert.equal(r.rows.length, 1);
    assert.deepEqual(Object.keys(r.rows[0]).sort(), ['key_id', 'organization_id', 'project_id', 'secret_hash', 'status']);
    assert.equal(r.rows[0].organization_id, A.org);
    const none = await appPool.query('select * from auth_lookup($1)', ['does-not-exist']);
    assert.equal(none.rows.length, 0);
    // direct table access without context still denied
    const direct = await appPool.query('select count(*)::int as n from api_keys');
    assert.equal(direct.rows[0].n, 0);
    // runtime role cannot be tricked into reading other columns through the function signature
    const e = await expectDenied(() => appPool.query('select prefix from auth_lookup($1)', [A.prefix]), 'non-exposed column');
    assert.equal(pgErrCode(e), '42703');
  });
});
