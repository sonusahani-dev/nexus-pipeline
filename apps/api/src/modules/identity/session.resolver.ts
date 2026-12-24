import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Db } from '@nexus/database';
import { CLOCK, CONFIG, DB_APP, csrfFor, hashToken, type AppConfig, type Clock, type ResolvedSession, type SessionResolver } from '../platform/index.js';

export const SESSION_IDLE_MS = 12 * 3600_000;       // SECURITY.md 3
export const SESSION_ABSOLUTE_MS = 14 * 86400_000;
const SLIDE_AFTER_MS = 60_000;                      // write last_seen/idle expiry at most once a minute per session

export const sessionCookieName = (cfg: AppConfig): string => (cfg.secureCookies ? '__Host-nexus_session' : 'nexus_session');

/** Base implementation of the platform SessionResolver port. Identity work (login, logout, rotation...) builds on the same table. */
@Injectable()
export class DbSessionResolver implements SessionResolver {
  readonly cookieName: string;
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(CONFIG) private readonly cfg: AppConfig) {
    this.cookieName = sessionCookieName(cfg);
  }

  async resolve(rawToken: string, _meta: { ip?: string; userAgent?: string }): Promise<ResolvedSession | null> {
    if (rawToken.length < 20 || rawToken.length > 200) return null;
    const now = new Date(this.clock.now());
    const r = await this.db.execute(sql`SELECT s.id, s.user_id, s.last_seen_at, s.idle_expires_at, s.expires_at, u.email, u.name, u.email_verified_at
      FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${hashToken(rawToken)} AND s.revoked_at IS NULL AND u.disabled_at IS NULL`);
    const row = r.rows[0] as { id: string; user_id: string; last_seen_at: string | Date; idle_expires_at: string | Date; expires_at: string | Date; email: string; name: string; email_verified_at: string | Date | null } | undefined;
    if (!row) return null;
    if (new Date(row.idle_expires_at) <= now || new Date(row.expires_at) <= now) return null;
    if (now.getTime() - new Date(row.last_seen_at).getTime() > SLIDE_AFTER_MS) {
      const idle = new Date(Math.min(now.getTime() + SESSION_IDLE_MS, new Date(row.expires_at).getTime()));
      await this.db.execute(sql`UPDATE user_sessions SET last_seen_at = ${now}, idle_expires_at = ${idle} WHERE id = ${row.id} AND revoked_at IS NULL`).catch(() => undefined);
    }
    return { sessionId: row.id, userId: row.user_id, email: row.email, name: row.name, emailVerified: row.email_verified_at !== null, csrfToken: csrfFor(this.cfg.sessionSecret, rawToken) };
  }
}
