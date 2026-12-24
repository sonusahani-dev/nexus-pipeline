// Partition provisioning and retention for the daily-partitioned tables (ADR-002 item 5, validated in spike S-5).
// Runs as nexus_maint: a LOGIN role that is a member of nexus_partitioner (owner of the partitioned parents) and nothing else.
import type pg from 'pg';

export const PARTITIONED_TABLES = ['error_events', 'ingest_requests', 'log_records', 'metric_points'] as const;
export type PartitionedTable = (typeof PARTITIONED_TABLES)[number];

const ORG_CTX = `(SELECT nullif(current_setting('app.org_id', true), '')::uuid)`;
const ADVISORY_LOCK_KEY = 7770002;
const DAY_MS = 86_400_000;

export const utcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * DAY_MS);
const ymd = (d: Date) => d.toISOString().slice(0, 10).replaceAll('-', '');
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function assertParent(parent: string): asserts parent is PartitionedTable {
  if (!(PARTITIONED_TABLES as readonly string[]).includes(parent)) throw new Error(`not a partitioned table: ${parent}`);
}
export const partitionName = (parent: PartitionedTable, day: Date) => `${parent}_p${ymd(day)}`;

export interface PartitionInfo {
  name: string;
  day: Date;
  rls: boolean;
  forced: boolean;
  policies: number;
  detachPending: boolean;
}

export async function listPartitions(db: pg.Pool | pg.PoolClient, parent: PartitionedTable): Promise<PartitionInfo[]> {
  assertParent(parent);
  const r = await db.query<{ name: string; rls: boolean; forced: boolean; policies: number; pending: boolean }>(
    `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
            (SELECT count(*)::int FROM pg_policy po WHERE po.polrelid = c.oid) AS policies, i.inhdetachpending AS pending
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = $1 AND p.relnamespace = 'public'::regnamespace ORDER BY c.relname`, [parent]);
  return r.rows.map((x) => {
    const m = /_p(\d{4})(\d{2})(\d{2})$/.exec(x.name);
    return { name: x.name, day: m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : new Date(0), rls: x.rls, forced: x.forced, policies: x.policies, detachPending: x.pending };
  });
}

/** Names of partitions that are missing RLS enable/force/policy (schema lint for provisioning). */
export const lintPartitions = (parts: PartitionInfo[]): string[] => parts.filter((p) => !p.rls || !p.forced || p.policies < 1).map((p) => p.name);

/** Whole future days (starting tomorrow) that have an attached partition. Alert when < 2 (ADR-002). */
export async function partitionsAhead(db: pg.Pool | pg.PoolClient, parent: PartitionedTable, now: Date = new Date()): Promise<number> {
  const parts = await listPartitions(db, parent);
  const have = new Set(parts.filter((p) => !p.detachPending).map((p) => p.name));
  let ahead = 0;
  for (let i = 1; i <= 60; i++) {
    if (have.has(partitionName(parent, addDays(utcDay(now), i)))) ahead++;
    else break;
  }
  return ahead;
}

export interface EnsureResult {
  created: string[];
  failed: { name: string; code?: string; error: string }[];
  skipped: boolean; // another maintenance runner holds the advisory lock
}

/**
 * Idempotently provision daily partitions for [fromDay, fromDay + days). One transaction per partition (DDL is
 * transactional). Explicit +00 bounds (never the session TimeZone). Attachment is verified through pg_inherits, NOT
 * CREATE TABLE IF NOT EXISTS (which silently skips a same-named non-partition table). One runner at a time.
 */
export async function ensurePartitions(pool: pg.Pool, opts: { parent: PartitionedTable; fromDay: Date; days: number }): Promise<EnsureResult> {
  assertParent(opts.parent);
  const client = await pool.connect();
  const result: EnsureResult = { created: [], failed: [], skipped: false };
  try {
    const lock = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [ADVISORY_LOCK_KEY]);
    if (!lock.rows[0]?.ok) return { ...result, skipped: true };
    const attached = new Set((await listPartitions(client, opts.parent)).map((p) => p.name));
    for (let i = 0; i < opts.days; i++) {
      const day = addDays(utcDay(opts.fromDay), i);
      const name = partitionName(opts.parent, day);
      if (attached.has(name)) continue;
      try {
        await client.query('BEGIN');
        await client.query(`CREATE TABLE ${name} PARTITION OF ${opts.parent} FOR VALUES FROM ('${isoDay(day)} 00:00:00+00') TO ('${isoDay(addDays(day, 1))} 00:00:00+00')`);
        await client.query(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
        await client.query(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
        await client.query(`CREATE POLICY tenant_isolation ON ${name} USING (organization_id = ${ORG_CTX}) WITH CHECK (organization_id = ${ORG_CTX})`);
        await client.query('COMMIT');
        result.created.push(name);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        const err = e as { code?: string; message: string };
        result.failed.push({ name, code: err.code, error: err.message });
      }
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

export interface RetireResult {
  dropped: string[];
  finalized: string[];
  /** detach/finalize/drop could not complete now (lock contention): retried by the next run, never forced with a blocking DROP */
  deferred: { name: string; reason: string }[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isLockContention = (e: { code?: string }) => e.code === '55P03' || e.code === '57014';

/**
 * Retention (ADR-002): DETACH PARTITION ... CONCURRENTLY in autocommit with lock_timeout/statement_timeout and bounded
 * retries with backoff, FINALIZE recovery of a cancelled (detach-pending) partition, then DROP of the detached table.
 * A blocking DROP of an attached partition is deliberately never issued: under a long reader it queues behind that reader
 * and stalls every insert for the whole wait (measured ~2 s in spike S-5, versus ~9 ms for the concurrent detach).
 */
export async function retirePartitions(
  pool: pg.Pool,
  opts: { parent: PartitionedTable; olderThan: Date; lockTimeoutMs?: number; statementTimeoutMs?: number; maxAttempts?: number; backoffMs?: number },
): Promise<RetireResult> {
  assertParent(opts.parent);
  // Guard: a retention cutoff in the future would retire live partitions. Retention only ever looks backwards.
  if (opts.olderThan.getTime() > Date.now()) throw new Error('retention cutoff must not be in the future');
  const lockMs = Math.trunc(opts.lockTimeoutMs ?? 2000);
  const stmtMs = Math.trunc(opts.statementTimeoutMs ?? 10_000);
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoff = opts.backoffMs ?? 500;
  const out: RetireResult = { dropped: [], finalized: [], deferred: [] };
  const client = await pool.connect();
  try {
    await client.query(`SET lock_timeout = ${lockMs}`);
    await client.query(`SET statement_timeout = ${stmtMs}`);
    for (const p of await listPartitions(client, opts.parent)) {
      const expired = addDays(p.day, 1).getTime() <= opts.olderThan.getTime();
      if (!p.detachPending && !expired) continue;
      let detached = false;
      if (p.detachPending) {
        try {
          await client.query(`ALTER TABLE ${opts.parent} DETACH PARTITION ${p.name} FINALIZE`);
          out.finalized.push(p.name);
          detached = true;
        } catch (e) {
          out.deferred.push({ name: p.name, reason: `finalize: ${(e as Error).message}` });
          continue;
        }
      } else {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            await client.query(`ALTER TABLE ${opts.parent} DETACH PARTITION ${p.name} CONCURRENTLY`); // autocommit: cannot run in a transaction block
            detached = true;
            break;
          } catch (e) {
            const err = e as { code?: string; message: string };
            if (isLockContention(err) && attempt < maxAttempts) { await sleep(backoff * 2 ** (attempt - 1)); continue; }
            out.deferred.push({ name: p.name, reason: `detach attempt ${attempt}/${maxAttempts}: ${err.code ?? ''} ${err.message}` });
            break;
          }
        }
      }
      if (!detached) continue;
      try {
        await client.query(`DROP TABLE ${p.name}`);
        out.dropped.push(p.name);
      } catch (e) {
        out.deferred.push({ name: p.name, reason: `drop: ${(e as Error).message}` });
      }
    }
    return out;
  } finally {
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
    client.release();
  }
}
