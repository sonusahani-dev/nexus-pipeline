import { sql } from 'drizzle-orm';
import type { Db } from '@nexus/database';

export interface PurgeResult { sessions: number; authTokens: number; throttle: number }

/**
 * Deletes expired identity rows. Designed for the WORKER pool (DELETE is granted to nexus_worker on exactly these tables).
 * Wired into the worker (worker.service.ts), which runs it with the worker pool.
 * `graceMs` keeps recently expired/revoked rows briefly for incident forensics.
 */
export async function purgeExpiredIdentityData(db: Db, now: Date = new Date(), graceMs = 24 * 3600_000): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - graceMs);
  const throttleCutoff = new Date(now.getTime() - 3600_000);
  const s = await db.execute(sql`DELETE FROM user_sessions WHERE expires_at < ${cutoff} OR idle_expires_at < ${cutoff} OR revoked_at < ${cutoff}`);
  const t = await db.execute(sql`DELETE FROM auth_tokens WHERE expires_at < ${cutoff} OR used_at < ${cutoff}`);
  const th = await db.execute(sql`DELETE FROM auth_throttle WHERE window_started_at < ${throttleCutoff} AND (blocked_until IS NULL OR blocked_until < ${now})`);
  return { sessions: s.rowCount ?? 0, authTokens: t.rowCount ?? 0, throttle: th.rowCount ?? 0 };
}
