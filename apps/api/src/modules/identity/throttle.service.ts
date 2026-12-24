import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '@nexus/database';
import { CLOCK, DB_APP, ProblemException, type Clock } from '../platform/index.js';

export const THROTTLE_WINDOW_MS = 15 * 60_000;
export const LOGIN_ACCOUNT_LIMIT = 5;
export const LOGIN_IP_LIMIT = 20;
export const MAIL_ACCOUNT_LIMIT = 5;
export const MAIL_IP_LIMIT = 30;
export const VERIFY_ATTEMPT_LIMIT = 5;
const BASE_DELAY_MS = 15_000;     // delay after the limit is reached, doubling with each further attempt
const MAX_DELAY_MS = 15 * 60_000; // never a hard lock: at most 15 minutes

export interface ThrottleKey { key: string; limit: number }

export const accountKey = (email: string, prefix = 'acct'): string => `${prefix}:${createHash('sha256').update(email).digest('hex')}`;
/** undefined = the client address could not be attributed (D1): callers then use account-level keys only, never a shared 'unknown' bucket. */
export const ipKey = (ip: string | undefined, prefix = 'ip'): string | undefined => (ip ? `${prefix}:${ip}` : undefined);

/**
 * Postgres-backed attempt counters (SECURITY.md 3): window counter + exponential delay, never a permanent lock.
 *
 * Attempts are RESERVED before the expensive work (defect D4): one atomic INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING
 * both checks the delay and counts the attempt, so N parallel requests cannot all pass a stale check. An attempt is allowed iff the
 * key is not currently delayed; once the counter reaches `limit` the same statement starts the delay, which therefore also covers the
 * attempt that is still in flight. A success clears (account) or refunds one (address) reservation; a failure simply keeps it.
 */
@Injectable()
export class ThrottleService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  /** Seconds until `key` may be used again, or 0. */
  async retryAfterSeconds(key: string): Promise<number> {
    const now = this.clock.now();
    const r = await this.db.execute(sql`SELECT blocked_until FROM auth_throttle WHERE key = ${key}`);
    const until = (r.rows[0] as { blocked_until: string | Date | null } | undefined)?.blocked_until;
    if (!until) return 0;
    const ms = new Date(until).getTime() - now;
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  }

  /** Atomically reserves one attempt. true = allowed (counted); false = delayed (nothing counted). */
  async reserve(key: string, limit: number): Promise<boolean> {
    const now = new Date(this.clock.now());
    const windowStart = new Date(now.getTime() - THROTTLE_WINDOW_MS);
    const next = sql`(CASE WHEN auth_throttle.window_started_at <= ${windowStart} THEN 1 ELSE auth_throttle.failures + 1 END)`;
    const r = await this.db.execute(sql`INSERT INTO auth_throttle (key, failures, window_started_at, blocked_until) VALUES (${key}, 1, ${now}, NULL)
      ON CONFLICT (key) DO UPDATE SET
        failures = ${next},
        window_started_at = CASE WHEN auth_throttle.window_started_at <= ${windowStart} THEN ${now}::timestamptz ELSE auth_throttle.window_started_at END,
        blocked_until = CASE WHEN ${next} >= ${limit}::int
          THEN ${now}::timestamptz + (LEAST(${BASE_DELAY_MS}::double precision * power(2, LEAST(${next} - ${limit}::int, 20)), ${MAX_DELAY_MS}::double precision) * interval '1 millisecond')
          ELSE NULL END
      WHERE auth_throttle.blocked_until IS NULL OR auth_throttle.blocked_until <= ${now}::timestamptz
      RETURNING failures`);
    return r.rows.length > 0;
  }

  /** Reserves every key; when any is delayed, releases the ones already taken and throws 429 + Retry-After. */
  async reserveAll(keys: Array<ThrottleKey | undefined>): Promise<ThrottleKey[]> {
    const taken: ThrottleKey[] = [];
    for (const k of keys) {
      if (!k) continue;
      if (await this.reserve(k.key, k.limit)) { taken.push(k); continue; }
      for (const t of taken) await this.refund(t.key, t.limit);
      const wait = Math.max(1, await this.retryAfterSeconds(k.key));
      throw new ProblemException(429, 'too_many_attempts', 'too many attempts, try again later', { 'retry-after': String(wait) }, { retry_after_seconds: wait });
    }
    return taken;
  }

  /** Gives back one reservation (success on a shared address key, or work that never ran). */
  async refund(key: string, limit: number): Promise<void> {
    await this.db.execute(sql`UPDATE auth_throttle SET failures = GREATEST(failures - 1, 0),
      blocked_until = CASE WHEN failures - 1 < ${limit}::int THEN NULL ELSE blocked_until END WHERE key = ${key}`);
  }

  async clear(key: string): Promise<void> {
    await this.db.execute(sql`UPDATE auth_throttle SET failures = 0, blocked_until = NULL WHERE key = ${key}`);
  }

  /** For mail-sending endpoints: false = over the limit (caller silently skips the side effect so the response stays uniform). Every key is counted. */
  async allowMail(keys: Array<ThrottleKey | undefined>): Promise<boolean> {
    let allowed = true;
    for (const k of keys) if (k && !(await this.reserve(k.key, k.limit))) allowed = false;
    return allowed;
  }
}
