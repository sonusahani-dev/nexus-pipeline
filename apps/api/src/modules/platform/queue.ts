import { sql } from 'drizzle-orm';
import type { TenantTx } from '@nexus/database';
import type { PgBoss } from 'pg-boss';

/** Queue names and the validated pg-boss configuration (ADR-004 3.9). Defaults are baselines from spike S-1, not guarantees. */
export const QUEUES = {
  processIngestRequest: 'process-ingest-request',
  processIngestRequestDlq: 'process-ingest-request-dlq',
} as const;

export const INGEST_QUEUE_OPTIONS = {
  // ADR-004 3.3: <= 8 attempts, exponential backoff starting at 5 s, capped at 10 min. pg-boss's backoff formula is NOT
  // proven equal to "full jitter" (spike S-1 only tested a fixed delay): do not describe it as jitter until verified.
  retryLimit: 8,
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 600,
  // Job expiry doubles as the crash-recovery bound: a job held by a killed worker becomes retryable after this (plus the
  // maintenance interval, see WORKER_BOSS_OPTIONS).
  expireInSeconds: 120,
  deadLetter: QUEUES.processIngestRequestDlq,
} as const;

/**
 * Runtime pg-boss options for producers and workers. Schema install and queue creation are an owner-run deploy step
 * (cli/queue-install.ts): runtime roles have no DDL (S-1 finding).
 */
export const RUNTIME_BOSS_OPTIONS = { migrate: false, createSchema: false, schedule: false } as const;
export const WORKER_BOSS_OPTIONS = {
  ...RUNTIME_BOSS_OPTIONS,
  supervise: true,
  // S-1 finding: crash recovery (expiry of jobs stuck `active` after a worker dies) runs on maintenanceIntervalSeconds,
  // whose DEFAULT IS HOURS. Set it explicitly: recovery latency is about expireInSeconds + this interval.
  maintenanceIntervalSeconds: 30,
  superviseIntervalSeconds: 10,
  monitorIntervalSeconds: 10,
} as const;
/** Ingest queue fetch: burst while batches come back full (default polling capped throughput at ~79 jobs/s in S-1). */
export const INGEST_WORK_OPTIONS = { pollingIntervalSeconds: 0.5, batchSize: 10, localConcurrency: 2, burstWhenBatchFull: true } as const;

export interface ProcessRequestJob {
  requestId: string;
  organizationId: string;
  /** Inbox partition key: lets the worker prune to one partition. */
  receivedAt: string;
}

/** Port (ADR-004): pg-boss today, the documented custom inbox poller as the fallback. */
export interface IngestQueue {
  /** Must enqueue INSIDE the caller's transaction so acceptance and queue entry commit or roll back together. */
  enqueueProcessRequest(tx: TenantTx, job: ProcessRequestJob): Promise<string>;
  /**
   * Additive (Phase 2, ingest admission): number of jobs waiting to be processed (queued + waiting for retry), bounded
   * (the count stops at DEPTH_COUNT_CAP). Optional so existing test doubles stay valid: callers must treat absence as "unknown".
   */
  depth?(): Promise<number>;
}

/** depth() never scans more than this many rows (bounded query, ADR-004 3.6: the overload signal must be cheap). */
export const DEPTH_COUNT_CAP = 100_000;

// --- Drizzle transaction -> pg-boss IDatabase adapter (validated for `send` only in spike S-1) --------------------------
function toDrizzleSql(text: string, values: unknown[] = []) {
  const parts = text.split(/\$(\d+)/);
  const chunks = parts.map((part, i) => (i % 2 === 0 ? sql.raw(part) : sql`${values[Number(part) - 1]}`));
  return sql.join(chunks, sql.raw(''));
}

/** pg-boss `db` backed by a Drizzle transaction: the job insert is part of the SAME transaction as the business rows. */
export function bossDbFromTx(tx: TenantTx): { executeSql(text: string, values?: unknown[]): Promise<{ rows: any[] }> } {
  return {
    async executeSql(text, values) {
      const r = await tx.execute(toDrizzleSql(text, values));
      return { rows: r.rows as any[] };
    },
  };
}

export class PgBossIngestQueue implements IngestQueue {
  constructor(private readonly boss: PgBoss) {}

  async enqueueProcessRequest(tx: TenantTx, job: ProcessRequestJob): Promise<string> {
    const id = await this.boss.send(QUEUES.processIngestRequest, job, { db: bossDbFromTx(tx) });
    if (!id) throw new Error('queue refused the job (null id)');
    return id;
  }

  async depth(): Promise<number> {
    const r = await this.boss.getDb().executeSql(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM pgboss.job WHERE name = $1 AND state IN ('created', 'retry') LIMIT ${DEPTH_COUNT_CAP + 1}) s`,
      [QUEUES.processIngestRequest],
    );
    return Number((r.rows[0] as { n: number } | undefined)?.n ?? 0);
  }
}
