import type pg from 'pg';

/**
 * Idempotency-key retention (docs/IDEMPOTENCY-RETENTION.md). The floor is the replay window of the inbox (ADR-004 3.3/3.5: 72 h); it is
 * also hard-coded in migration 0004 (function clamp + policies), so it cannot be lowered from configuration or from a caller.
 */
export const IDEMPOTENCY_RETENTION_FLOOR_HOURS = 72;
export const IDEMPOTENCY_RETENTION_DEFAULT_HOURS = 72;
export const IDEMPOTENCY_RETENTION_MAX_HOURS = 24 * 30;

/** Parses INGEST_IDEMPOTENCY_RETENTION_HOURS. Unset -> default. Below the floor, non-numeric or absurdly large -> startup error (never silently clamped). */
export function resolveIdempotencyRetentionHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INGEST_IDEMPOTENCY_RETENTION_HOURS;
  if (raw === undefined || raw.trim() === '') return IDEMPOTENCY_RETENTION_DEFAULT_HOURS;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`INGEST_IDEMPOTENCY_RETENTION_HOURS must be a number, got "${raw}"`);
  if (n < IDEMPOTENCY_RETENTION_FLOOR_HOURS) throw new Error(`INGEST_IDEMPOTENCY_RETENTION_HOURS=${raw} is below the hard floor of ${IDEMPOTENCY_RETENTION_FLOOR_HOURS} h (inbox replay window)`);
  if (n > IDEMPOTENCY_RETENTION_MAX_HOURS) throw new Error(`INGEST_IDEMPOTENCY_RETENTION_HOURS=${raw} exceeds the maximum of ${IDEMPOTENCY_RETENTION_MAX_HOURS} h`);
  return n;
}

export interface PurgeOptions {
  /** Rows older than this instant are eligible. Default: now - retention. The database additionally clamps it to now() - 72 h. */
  cutoff?: Date;
  now?: Date;
  retentionHours?: number;
  batchSize?: number;
  /** Hard cap on batches per run (cap on work and on the time a run can hold a pool connection). */
  maxBatches?: number;
  sleepMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PurgeReport { deleted: number; batches: number; cutoff: Date; capped: boolean }

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Deletes expired ingest_idempotency rows in bounded batches through purge_ingest_idempotency() (SECURITY DEFINER, ADR-003), as nexus_worker.
 * One short transaction per batch with statement/lock timeouts; SKIP LOCKED makes concurrent runners (several workers) take disjoint
 * batches without waiting for each other or for ingestion inserts. Idempotent: a repeat run finds nothing older than the cutoff.
 */
export async function runIdempotencyPurge(pool: pg.Pool, o: PurgeOptions = {}): Promise<PurgeReport> {
  const now = o.now ?? new Date();
  const cutoff = o.cutoff ?? new Date(now.getTime() - (o.retentionHours ?? resolveIdempotencyRetentionHours()) * 3_600_000);
  const batchSize = o.batchSize ?? 5000;
  const maxBatches = o.maxBatches ?? 100;
  const sleep = o.sleep ?? defaultSleep;
  let deleted = 0;
  let batches = 0;
  let capped = false;
  for (;;) {
    if (batches >= maxBatches) { capped = true; break; }
    const client = await pool.connect();
    let n: number;
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${Math.trunc(o.statementTimeoutMs ?? 30_000)}`);
      await client.query(`SET LOCAL lock_timeout = ${Math.trunc(o.lockTimeoutMs ?? 2_000)}`);
      const r = await client.query<{ n: number }>('SELECT public.purge_ingest_idempotency($1::timestamptz, $2::int) AS n', [cutoff, batchSize]);
      await client.query('COMMIT');
      n = r.rows[0]!.n;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    batches++;
    deleted += n;
    if (n < batchSize) break; // drained (or only locked rows remain: the next run takes them)
    await sleep(o.sleepMs ?? 50);
  }
  return { deleted, batches, cutoff, capped };
}
