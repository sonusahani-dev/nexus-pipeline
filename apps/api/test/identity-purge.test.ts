import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { createSession, createUser, dbs, pools } from './helpers.js';
import { purgeExpiredIdentityData } from '../src/modules/identity/index.js';
import { hashToken } from '../src/modules/platform/index.js';

describe('purgeExpiredIdentityData (worker role)', () => {
  it('deletes expired sessions, tokens and throttle rows, keeps live ones', async () => {
    const u = await createUser();
    const live = await createSession(u.id);
    const expired = await createSession(u.id, { absoluteMs: -3 * 86400_000, idleMs: -3 * 86400_000 });
    const revokedOld = await createSession(u.id);
    await pools.owner.query(`UPDATE user_sessions SET revoked_at = now() - interval '3 days' WHERE id = $1`, [revokedOld.sessionId]);

    const mkToken = (expires: string, used: string | null) => pools.owner.query(
      `INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, used_at) VALUES ($1,$2,'password_reset',$3, now() + $4::interval, ${used ? 'now() - $5::interval' : 'NULL'})`,
      used ? [uuidv7(), u.id, hashToken(uuidv7()), expires, used] : [uuidv7(), u.id, hashToken(uuidv7()), expires]);
    await mkToken('-3 days', null);
    await mkToken('1 hour', null);
    const liveTokenCount = 1;

    const oldKey = `acct:purge-old-${uuidv7()}`; const freshKey = `acct:purge-fresh-${uuidv7()}`; const blockedKey = `acct:purge-blocked-${uuidv7()}`;
    await pools.owner.query(`INSERT INTO auth_throttle (key, failures, window_started_at) VALUES ($1, 3, now() - interval '3 hours'), ($2, 1, now())`, [oldKey, freshKey]);
    await pools.owner.query(`INSERT INTO auth_throttle (key, failures, window_started_at, blocked_until) VALUES ($1, 9, now() - interval '3 hours', now() + interval '10 minutes')`, [blockedKey]);

    const r = await purgeExpiredIdentityData(dbs.worker);
    expect(r.sessions).toBeGreaterThanOrEqual(2);
    expect(r.authTokens).toBeGreaterThanOrEqual(1);
    expect(r.throttle).toBeGreaterThanOrEqual(1);

    const sessions = (await pools.owner.query('SELECT id FROM user_sessions WHERE user_id = $1', [u.id])).rows.map((x) => x.id);
    expect(sessions).toEqual([live.sessionId]);
    expect(sessions).not.toContain(expired.sessionId);
    expect((await pools.owner.query('SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1', [u.id])).rows[0].n).toBe(liveTokenCount);
    const keys = (await pools.owner.query('SELECT key FROM auth_throttle WHERE key = ANY($1)', [[oldKey, freshKey, blockedKey]])).rows.map((x) => x.key).sort();
    expect(keys).toEqual([blockedKey, freshKey].sort());
    await pools.owner.query('DELETE FROM auth_throttle WHERE key = ANY($1)', [[freshKey, blockedKey]]);
  });
});
