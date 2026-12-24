// S-1 shared helpers: database/role setup, Drizzle->pg-boss transaction adapter. Spike code only.
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgBoss } from 'pg-boss';
import { HOST, PORT, pool, superQuery } from '../lib/config.mjs';

export const DB = 's1_queue';
export const PW = { s1_owner: 'owner_pw', s1_app: 'app_pw', s1_worker: 'worker_pw' };

export function url(role, db = DB) {
  return `postgres://${role}:${PW[role]}@${HOST}:${PORT}/${db}`;
}

export function rolePool(role, opts = {}) {
  return new (pool('superuser', DB).constructor)({ host: HOST, port: PORT, database: DB, user: role, password: PW[role], max: 10, ...opts });
}

const orgCtx = `(SELECT nullif(current_setting('app.org_id', true), '')::uuid)`;

export async function setupDb() {
  await superQuery('postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  for (const r of Object.keys(PW)) await superQuery('postgres', `DROP ROLE IF EXISTS ${r}`);
  await superQuery('postgres', `CREATE ROLE s1_owner LOGIN PASSWORD '${PW.s1_owner}'`);
  await superQuery('postgres', `CREATE ROLE s1_app LOGIN NOBYPASSRLS PASSWORD '${PW.s1_app}'`);
  await superQuery('postgres', `CREATE ROLE s1_worker LOGIN NOBYPASSRLS PASSWORD '${PW.s1_worker}'`);
  await superQuery('postgres', `CREATE DATABASE ${DB} OWNER s1_owner`);

  const owner = rolePool('s1_owner', { max: 1 });
  try {
    await owner.query(`
      CREATE TABLE ingest_requests (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL,
        payload jsonb NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        attempts int NOT NULL DEFAULT 0
      );
      CREATE TABLE events (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL,
        request_id uuid NOT NULL,
        seq int NOT NULL,
        UNIQUE (organization_id, request_id, seq)
      );
      CREATE TABLE side_effects (id bigserial PRIMARY KEY, organization_id uuid NOT NULL, request_id uuid NOT NULL, note text);
      DO $$ DECLARE t text; BEGIN
        FOREACH t IN ARRAY ARRAY['ingest_requests','events','side_effects'] LOOP
          EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
          EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
          EXECUTE format($f$CREATE POLICY tenant_isolation ON %I USING (organization_id = ${orgCtx}) WITH CHECK (organization_id = ${orgCtx})$f$, t);
        END LOOP; END $$;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_requests, events, side_effects TO s1_app, s1_worker;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO s1_app, s1_worker;
    `);
  } finally {
    await owner.end();
  }

  // Install pg-boss schema as the OWNER (deploy-time step), create queues, then grant to runtime roles.
  const installer = new PgBoss({ connectionString: url('s1_owner'), supervise: false, schedule: false });
  installer.on('error', () => {});
  await installer.start();
  await installer.createQueue('ingest_dlq');
  await installer.createQueue('ingest', {
    retryLimit: 3, retryDelay: 1, retryBackoff: false, expireInSeconds: 3600, deadLetter: 'ingest_dlq',
  });
  await installer.createQueue('ingest_fast_retry', {
    retryLimit: 2, retryDelay: 1, expireInSeconds: 3600, deadLetter: 'ingest_dlq',
  });
  await installer.createQueue('ingest_short_expiry', {
    retryLimit: 3, retryDelay: 1, expireInSeconds: 5, deadLetter: 'ingest_dlq',
  });
  await installer.stop({ graceful: true, wait: true });

  const su = pool('superuser', DB, { max: 1 });
  try {
    await su.query(`GRANT USAGE ON SCHEMA pgboss TO s1_app, s1_worker`);
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO s1_app, s1_worker`);
    await su.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO s1_app, s1_worker`);
    await su.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO s1_app, s1_worker`);
  } finally {
    await su.end();
  }
}

/** Runtime boss: non-owner role, NO DDL (migrate/createSchema off), no supervision unless asked. */
export function runtimeBoss(role, extra = {}) {
  const boss = new PgBoss({
    connectionString: url(role),
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    ...extra,
  });
  boss.on('error', (e) => { if (process.env.S1_DEBUG) console.error('boss error', e.message); });
  return boss;
}

/** Convert pg-boss executeSql($1,$2...) into a Drizzle sql object so it runs INSIDE the Drizzle transaction. */
export function toDrizzleSql(text, values = []) {
  const parts = text.split(/\$(\d+)/);
  const chunks = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) chunks.push(sql.raw(parts[i]));
    else chunks.push(sql`${values[Number(parts[i]) - 1]}`);
  }
  return sql.join(chunks, sql.raw(''));
}

/** pg-boss IDatabase backed by a Drizzle transaction handle. */
export function bossDbFromTx(tx) {
  return {
    async executeSql(text, values) {
      const r = await tx.execute(toDrizzleSql(text, values));
      return { rows: r.rows };
    },
  };
}

export async function withTenant(db, orgId, fn) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}

export function drizzleFor(p) {
  return drizzle(p);
}

export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 100, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
