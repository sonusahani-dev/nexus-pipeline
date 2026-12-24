// S-5 spike: in-app partition maintenance (idempotent, UTC-explicit, RLS-aware) + lint helpers. Spike code only.
import pg from 'pg';
import { HOST, PORT, SUPER, superQuery } from '../lib/config.mjs';

export const DB = 's5_partitions';
export const PW = { s5_owner: 'owner_pw', s5_app: 'app_pw', s5_maint: 'maint_pw', s5_system: 'system_pw' };

export const client = (role, opts = {}) => new pg.Client({ host: HOST, port: PORT, database: DB, user: role, password: PW[role], ...opts });
export const superClient = () => new pg.Client({ host: HOST, port: PORT, database: DB, ...SUPER });

const ORG_CTX = `(SELECT nullif(current_setting('app.org_id', true), '')::uuid)`;

export async function setupDb() {
  await superQuery('postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  for (const r of Object.keys(PW)) await superQuery('postgres', `DROP ROLE IF EXISTS ${r}`);
  await superQuery('postgres', `CREATE ROLE s5_owner LOGIN PASSWORD '${PW.s5_owner}'`);
  await superQuery('postgres', `CREATE ROLE s5_app LOGIN NOBYPASSRLS PASSWORD '${PW.s5_app}'`);
  await superQuery('postgres', `CREATE ROLE s5_maint LOGIN NOBYPASSRLS PASSWORD '${PW.s5_maint}'`); // maintenance role, NOT owner
  await superQuery('postgres', `CREATE ROLE s5_system LOGIN BYPASSRLS PASSWORD '${PW.s5_system}'`); // models nexus_system
  await superQuery('postgres', `CREATE DATABASE ${DB} OWNER s5_owner`);
  const o = client('s5_owner');
  await o.connect();
  try {
    await o.query(`
      CREATE TABLE error_events (
        id uuid NOT NULL,
        organization_id uuid NOT NULL,
        project_id uuid NOT NULL,
        event_id uuid NOT NULL,
        occurred_at timestamptz NOT NULL,
        message text,
        payload jsonb,
        PRIMARY KEY (occurred_at, id)
      ) PARTITION BY RANGE (occurred_at);
      CREATE UNIQUE INDEX error_events_dedup ON error_events (organization_id, project_id, event_id, occurred_at);
      CREATE INDEX error_events_org_proj_time ON error_events (organization_id, project_id, occurred_at DESC);
      ALTER TABLE error_events ENABLE ROW LEVEL SECURITY;
      ALTER TABLE error_events FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON error_events USING (organization_id = ${ORG_CTX}) WITH CHECK (organization_id = ${ORG_CTX});
      GRANT SELECT, INSERT ON error_events TO s5_app;
      GRANT USAGE ON SCHEMA public TO s5_app, s5_maint, s5_system;
    `);
  } finally {
    await o.end();
  }
}

const ymd = (d) => d.toISOString().slice(0, 10).replaceAll('-', '');
const iso = (d) => d.toISOString().slice(0, 10);
export const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
export const utcDay = (s) => new Date(`${s}T00:00:00Z`);

/**
 * Idempotently provision daily partitions for [from, from+days). One transaction PER partition (DDL is transactional,
 * so a failure never leaves a half-created partition). Explicit +00 offsets: never depend on session TimeZone.
 */
export async function ensurePartitions(c, { parent = 'error_events', from, days, onError = 'throw' }) {
  const created = [];
  const failed = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    const name = `${parent}_p${ymd(d)}`;
    try {
      await c.query('BEGIN');
      const exists = await c.query(`select 1 from pg_inherits i join pg_class p on p.oid = i.inhparent join pg_class c on c.oid = i.inhrelid where p.relname = $1 and c.relname = $2`, [parent, name]);
      if (exists.rowCount === 0) {
        await c.query(`CREATE TABLE ${name} PARTITION OF ${parent} FOR VALUES FROM ('${iso(d)} 00:00:00+00') TO ('${iso(addDays(d, 1))} 00:00:00+00')`);
        await c.query(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
        await c.query(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
        await c.query(`CREATE POLICY tenant_isolation ON ${name} USING (organization_id = ${ORG_CTX}) WITH CHECK (organization_id = ${ORG_CTX})`);
        created.push(name);
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      failed.push({ name, error: e.message, code: e.code });
      if (onError === 'throw') throw e;
    }
  }
  return { created, failed };
}

/** Partitions of `parent`: name, bounds, RLS flags, policy count. Used by the schema-lint and monitoring. */
export async function listPartitions(c, parent = 'error_events') {
  const r = await c.query(`
    select c.relname as name, pg_get_expr(c.relpartbound, c.oid) as bound, c.relrowsecurity as rls, c.relforcerowsecurity as forced,
           (select count(*)::int from pg_policy po where po.polrelid = c.oid) as policies, i.inhdetachpending as detach_pending
    from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
    where p.relname = $1 order by c.relname`, [parent]);
  return r.rows;
}

/** Monitoring metric: how many whole future days have a partition (alert when < 2: ADR-004 clock policy needs today+1). */
export async function partitionsAhead(c, now = new Date(), parent = 'error_events') {
  const parts = await listPartitions(c, parent);
  let ahead = 0;
  for (let i = 1; i <= 30; i++) {
    const name = `${parent}_p${ymd(addDays(utcDay(iso(now)), i))}`;
    if (parts.some((p) => p.name === name && !p.detach_pending)) ahead++; else break;
  }
  return ahead;
}

export const lintPartitions = (parts) => parts.filter((p) => !p.rls || !p.forced || p.policies < 1).map((p) => p.name);
