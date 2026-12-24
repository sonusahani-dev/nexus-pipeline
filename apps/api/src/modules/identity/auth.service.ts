import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { authEvents, authTokens, userSessions, users, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { CLOCK, CONFIG, DB_APP, ProblemException, csrfFor, hashToken, newOpaqueToken, type AppConfig, type Clock } from '../platform/index.js';
import { hashLimiter, type HashLimiter, type HashPriority } from './hash-limiter.js';
import { MAILER, type Mailer } from '../platform/index.js';
import { dummyVerify, hashPassword, needsRehash, passwordPolicyViolation, verifyPassword } from './password.js';
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, sessionCookieName } from './session.resolver.js';
import { LOGIN_ACCOUNT_LIMIT, LOGIN_IP_LIMIT, MAIL_ACCOUNT_LIMIT, MAIL_IP_LIMIT, VERIFY_ATTEMPT_LIMIT, ThrottleService, accountKey, ipKey, type ThrottleKey } from './throttle.service.js';

export const VERIFY_TOKEN_TTL_MS = 24 * 3600_000;
export const RESET_TOKEN_TTL_MS = 3600_000;

/** `ip` is the vouched client address (req.clientIp). undefined = unattributed (D1): no address-level throttle key is ever created. */
export interface ReqMeta { ip?: string | undefined; userAgent?: string | undefined; requestId?: string | undefined }
export interface IssuedSession { setCookie: string; csrfToken: string; sessionId: string; user: { id: string; email: string; name: string } }
export interface SessionSummary { id: string; createdAt: string; lastSeenAt: string; expiresAt: string; idleExpiresAt: string; userAgent: string | null; ip: string | null; current: boolean }

const INVALID_CREDENTIALS = () => new ProblemException(401, 'invalid_credentials', 'invalid email or password');
const INVALID_TOKEN = () => new ProblemException(400, 'invalid_token', 'the link is invalid or has expired');

/** The credential submitted with one registration request; it only becomes users.password_hash when THAT request's token is redeemed (D2). */
interface Pending { hash: string; name: string }

@Injectable()
export class AuthService {
  readonly cookieName: string;
  /** Process-wide cap on concurrent scrypt work (D3). Public so tests can substitute an instrumented limiter. */
  limiter: HashLimiter = hashLimiter;
  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(ThrottleService) private readonly throttle: ThrottleService,
  ) {
    this.cookieName = sessionCookieName(cfg);
  }

  private now(): Date { return new Date(this.clock.now()); }

  // ------------------------------------------------------------------------------------------ cookies
  sessionCookie(token: string): string {
    return `${this.cookieName}=${token}; Max-Age=${Math.floor(SESSION_ABSOLUTE_MS / 1000)}; Path=/; HttpOnly; SameSite=Lax${this.cfg.secureCookies ? '; Secure' : ''}`;
  }
  clearCookie(): string {
    return `${this.cookieName}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; SameSite=Lax${this.cfg.secureCookies ? '; Secure' : ''}`;
  }

  // ------------------------------------------------------------------------------------------ helpers
  private async event(tx: Db | TenantTx, event: string, userId: string | null, meta: ReqMeta, data: Record<string, unknown> = {}): Promise<void> {
    await (tx as Db).insert(authEvents).values({ id: uuidv7(), occurredAt: this.now(), userId, event, ip: meta.ip ?? null, userAgent: meta.userAgent ?? null, requestId: meta.requestId ?? null, data });
  }

  // Every scrypt operation goes through the limiter (bounded concurrency, 503 when saturated).
  private hash(password: string, priority: HashPriority): Promise<string> { return this.limiter.run('hash', () => hashPassword(password), priority); }
  private verify(label: string, password: string, stored: string, priority: HashPriority = 'high'): Promise<boolean> { return this.limiter.run(label, () => verifyPassword(password, stored), priority); }
  private dummy(password: string): Promise<void> { return this.limiter.run('dummy', () => dummyVerify(password), 'high'); }

  private async insertSession(tx: TenantTx, user: { id: string; email: string; name: string }, meta: ReqMeta): Promise<IssuedSession> {
    const token = newOpaqueToken();
    const now = this.now();
    const id = uuidv7();
    await tx.insert(userSessions).values({
      id, userId: user.id, tokenHash: hashToken(token), createdAt: now, lastSeenAt: now,
      idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS), expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
      userAgent: meta.userAgent ?? null, ip: meta.ip ?? null,
    });
    return { setCookie: this.sessionCookie(token), csrfToken: csrfFor(this.cfg.sessionSecret, token), sessionId: id, user };
  }

  /**
   * Creates a one-time token (hash stored), superseding earlier unused tokens of the same kind for the user. Returns the raw token.
   * For email_verify the credential submitted with this registration travels in the token row (`pending`), never in users.
   */
  private async issueToken(tx: TenantTx, userId: string, kind: 'email_verify' | 'password_reset', pending?: Pending): Promise<string> {
    const now = this.now();
    await tx.update(authTokens).set({ usedAt: now }).where(and(eq(authTokens.userId, userId), eq(authTokens.kind, kind), isNull(authTokens.usedAt)));
    const token = newOpaqueToken();
    const expires = new Date(now.getTime() + (kind === 'email_verify' ? VERIFY_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS));
    await tx.execute(sql`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_at, pending_password_hash, pending_name)
      VALUES (${uuidv7()}, ${userId}, ${kind}, ${hashToken(token)}, ${expires}, ${now}, ${pending?.hash ?? null}, ${pending?.name ?? null})`);
    return token;
  }

  /** Row lock on the user (serialises concurrent registrations / verifications on the same row; always taken BEFORE token rows, so no deadlock). */
  private async lockUser(tx: TenantTx, userId: string): Promise<{ verified: boolean; disabled: boolean } | undefined> {
    const r = await tx.execute(sql`SELECT email_verified_at, disabled_at FROM users WHERE id = ${userId} FOR UPDATE`);
    const row = r.rows[0] as { email_verified_at: unknown; disabled_at: unknown } | undefined;
    return row ? { verified: row.email_verified_at !== null, disabled: row.disabled_at !== null } : undefined;
  }

  private async mailVerification(email: string, token: string): Promise<void> {
    const link = `${this.cfg.webOrigin}/verify-email?token=${token}`;
    await this.mailer.send({ to: email, kind: 'verify_email', subject: 'Verify your NEXUS email address', text: `Confirm your email address: ${link}\nYou will be asked for the password you chose when you registered. The link expires in 24 hours.`, link, token });
  }

  private mailKeys(email: string, meta: ReqMeta): Array<ThrottleKey | undefined> {
    const ip = ipKey(meta.ip, 'mail');
    return [{ key: accountKey(email, 'mail'), limit: MAIL_ACCOUNT_LIMIT }, ip ? { key: ip, limit: MAIL_IP_LIMIT } : undefined];
  }

  // ------------------------------------------------------------------------------------------ register / verify
  /**
   * Uniform outcome whether or not the address exists (the caller always answers 202).
   *
   * D2 design: an unverified account NEVER holds a usable credential. users.password_hash stays NULL until verification; each
   * registration call stores the hash of the password submitted in THAT call on its own email_verify token and invalidates every
   * earlier token, so the freshest registration is the only one that can ever be redeemed. verify-email additionally requires the
   * password again, so a link mailed to the real owner cannot activate a password chosen by someone else. A verified account is
   * never modified by register (it only gets an account_exists mail).
   */
  async register(input: { email: string; password: string; name: string }, meta: ReqMeta): Promise<void> {
    const violation = passwordPolicyViolation(input.password);
    if (violation) throw new ProblemException(422, 'weak_password', violation);
    // D3: budget first (cheap), hash second (expensive). A throttled request does no hashing and no writes.
    if (!(await this.throttle.allowMail(this.mailKeys(input.email, meta)))) return;
    const pending: Pending = { hash: await this.hash(input.password, 'low'), name: input.name }; // always paid, so timing does not reveal existing accounts

    for (let attempt = 0; attempt < 2; attempt++) {
      const [existing] = await this.db.select().from(users).where(eq(users.email, input.email)).limit(1);
      if (existing) {
        if (existing.emailVerifiedAt) {
          await this.mailer.send({ to: existing.email, kind: 'account_exists', subject: 'You already have a NEXUS account', text: `Someone tried to register this address, but an account already exists. Sign in at ${this.cfg.webOrigin}/login or reset your password at ${this.cfg.webOrigin}/forgot-password. If this was not you, ignore this message.` });
          return;
        }
        if (existing.disabledAt) return;
        // Re-registration of an unverified address: the new submission replaces the old credential; every older token and session is dead.
        const token = await this.db.transaction(async (tx) => {
          const state = await this.lockUser(tx, existing.id);
          if (!state || state.verified || state.disabled) return null; // verified in the meantime: never touched
          await tx.update(users).set({ passwordHash: null }).where(eq(users.id, existing.id));
          await tx.update(userSessions).set({ revokedAt: this.now() }).where(and(eq(userSessions.userId, existing.id), isNull(userSessions.revokedAt)));
          const t = await this.issueToken(tx, existing.id, 'email_verify', pending);
          await this.event(tx, 'register_resubmitted', existing.id, meta);
          return t;
        });
        if (token) await this.mailVerification(existing.email, token);
        return;
      }
      const id = uuidv7();
      try {
        const token = await this.db.transaction(async (tx) => {
          await tx.insert(users).values({ id, email: input.email, passwordHash: null, name: input.name, createdAt: this.now() });
          const t = await this.issueToken(tx, id, 'email_verify', pending);
          await this.event(tx, 'register', id, meta);
          return t;
        });
        await this.mailVerification(input.email, token);
        return;
      } catch (e) {
        const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
        if (code !== '23505') throw e;
        // lost a registration race: loop once and treat the winner's row like any other existing row
      }
    }
  }

  /**
   * Redeems a verification link. Needs the password chosen in the registration that produced THIS token (the hash is on the token
   * row): wrong password, unknown/used/expired/superseded token and legacy tokens all answer the same 400 invalid_token.
   * Success activates exactly that credential, marks the email verified, revokes every session and consumes every other token.
   */
  async verifyEmail(token: string, password: string, meta: ReqMeta): Promise<void> {
    const now = this.now();
    const r = await this.db.execute(sql`SELECT id, user_id, pending_password_hash, pending_name FROM auth_tokens
      WHERE token_hash = ${hashToken(token)} AND kind = 'email_verify' AND used_at IS NULL AND expires_at > ${now}`);
    const row = r.rows[0] as { id: string; user_id: string; pending_password_hash: string | null; pending_name: string | null } | undefined;
    if (!row || !row.pending_password_hash) throw INVALID_TOKEN();

    const key: ThrottleKey = { key: `vfy:${row.user_id}`, limit: VERIFY_ATTEMPT_LIMIT };
    await this.throttle.reserveAll([key]);
    let ok: boolean;
    try {
      ok = await this.verify('verify-pending', password, row.pending_password_hash);
    } catch (e) {
      if (e instanceof ProblemException && e.httpStatus === 503) await this.throttle.refund(key.key, key.limit);
      throw e;
    }
    if (!ok) { await this.event(this.db, 'email_verify_failure', row.user_id, meta).catch(() => undefined); throw INVALID_TOKEN(); }

    await this.db.transaction(async (tx) => {
      const state = await this.lockUser(tx, row.user_id);
      if (!state || state.verified || state.disabled) throw INVALID_TOKEN();
      const claimed = await tx.update(authTokens).set({ usedAt: now })
        .where(and(eq(authTokens.id, row.id), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now))).returning({ id: authTokens.id });
      if (!claimed.length) throw INVALID_TOKEN(); // superseded by a newer registration, or redeemed concurrently
      await tx.execute(sql`UPDATE users SET password_hash = ${row.pending_password_hash}, name = coalesce(${row.pending_name}, name), email_verified_at = ${now} WHERE id = ${row.user_id}`);
      await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, row.user_id), isNull(userSessions.revokedAt)));
      await tx.update(authTokens).set({ usedAt: now }).where(and(eq(authTokens.userId, row.user_id), isNull(authTokens.usedAt)));
      await this.event(tx, 'email_verified', row.user_id, meta);
    });
    await this.throttle.clear(key.key);
  }

  /** Re-sends the link for the LATEST pending registration, carrying its credential unchanged (it never adopts a new one). */
  async resendVerification(email: string, meta: ReqMeta): Promise<void> {
    if (!(await this.throttle.allowMail(this.mailKeys(email, meta)))) return;
    const [u] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!u || u.emailVerifiedAt || u.disabledAt) return;
    const token = await this.db.transaction(async (tx) => {
      const state = await this.lockUser(tx, u.id);
      if (!state || state.verified || state.disabled) return null;
      const r = await tx.execute(sql`SELECT pending_password_hash, pending_name FROM auth_tokens
        WHERE user_id = ${u.id} AND kind = 'email_verify' AND pending_password_hash IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`);
      const last = r.rows[0] as { pending_password_hash: string; pending_name: string | null } | undefined;
      if (!last) return null;
      return this.issueToken(tx, u.id, 'email_verify', { hash: last.pending_password_hash, name: last.pending_name ?? u.name });
    });
    if (token) await this.mailVerification(u.email, token);
  }

  // ------------------------------------------------------------------------------------------ login
  /**
   * D4: the attempt is RESERVED (one atomic statement per key: attributed address, then account) BEFORE any hashing, so parallel
   * guesses cannot all be verified. A failure keeps its reservation; success clears the account counter and refunds the address one.
   * D1: the address key exists only when the client address is attributed; otherwise only the account is throttled.
   */
  async login(input: { email: string; password: string }, meta: ReqMeta): Promise<IssuedSession> {
    const acct: ThrottleKey = { key: accountKey(input.email), limit: LOGIN_ACCOUNT_LIMIT };
    const ipk = ipKey(meta.ip);
    const ip: ThrottleKey | undefined = ipk ? { key: ipk, limit: LOGIN_IP_LIMIT } : undefined;
    try {
      await this.throttle.reserveAll([ip, acct]);
    } catch (e) {
      await this.event(this.db, 'login_throttled', null, meta).catch(() => undefined);
      throw e;
    }
    const refundAll = async (): Promise<void> => { if (ip) await this.throttle.refund(ip.key, ip.limit); await this.throttle.refund(acct.key, acct.limit); };
    try {
      return await this.loginReserved(input, meta, acct, ip, refundAll);
    } catch (e) {
      if (e instanceof ProblemException && e.httpStatus === 503) await refundAll().catch(() => undefined); // no verification ran: do not charge the attempt
      throw e;
    }
  }

  private async loginReserved(input: { email: string; password: string }, meta: ReqMeta, acct: ThrottleKey, ip: ThrottleKey | undefined, refundAll: () => Promise<void>): Promise<IssuedSession> {
    const fail = async (userId: string | null, reason: string): Promise<never> => {
      await this.event(this.db, 'login_failure', userId, meta, { reason });
      throw INVALID_CREDENTIALS();
    };

    const [user] = await this.db.select().from(users).where(eq(users.email, input.email)).limit(1);
    if (!user) { await this.dummy(input.password); return fail(null, 'unknown_account'); }

    if (!user.emailVerifiedAt) {
      // An unverified row has no credential. Only the person who knows the password submitted with the latest registration learns the
      // account is waiting for verification (403); everybody else gets the ordinary uniform 401.
      const r = await this.db.execute(sql`SELECT pending_password_hash FROM auth_tokens WHERE user_id = ${user.id} AND kind = 'email_verify' AND pending_password_hash IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`);
      const pending = (r.rows[0] as { pending_password_hash: string } | undefined)?.pending_password_hash;
      if (!pending || user.disabledAt) { await this.dummy(input.password); return fail(null, 'unknown_account'); }
      if (!(await this.verify('login-verify', input.password, pending))) return fail(user.id, 'bad_password');
      await this.event(this.db, 'login_failure', user.id, meta, { reason: 'email_not_verified' });
      await refundAll(); // correct credential, not a guess
      throw new ProblemException(403, 'email_not_verified', 'verify your email address before signing in');
    }

    if (!user.passwordHash) { await this.dummy(input.password); return fail(null, 'unknown_account'); }
    if (!(await this.verify('login-verify', input.password, user.passwordHash))) return fail(user.id, 'bad_password');
    if (user.disabledAt) return fail(user.id, 'disabled');
    const upgraded = needsRehash(user.passwordHash) ? await this.limiter.run('rehash', () => hashPassword(input.password), 'high') : null;
    const issued = await this.db.transaction(async (tx) => {
      if (upgraded) await tx.update(users).set({ passwordHash: upgraded }).where(eq(users.id, user.id));
      const s = await this.insertSession(tx, { id: user.id, email: user.email, name: user.name }, meta);
      await this.event(tx, 'login_success', user.id, meta, { session_id: s.sessionId });
      return s;
    });
    await this.throttle.clear(acct.key);
    if (ip) await this.throttle.refund(ip.key, ip.limit);
    return issued;
  }

  // ------------------------------------------------------------------------------------------ logout / sessions
  async logout(userId: string, sessionId: string, meta: ReqMeta): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.update(userSessions).set({ revokedAt: this.now() }).where(and(eq(userSessions.id, sessionId), eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
      await this.event(tx, 'logout', userId, meta, { session_id: sessionId });
    });
  }

  async logoutAll(userId: string, meta: ReqMeta): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.update(userSessions).set({ revokedAt: this.now() }).where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt))).returning({ id: userSessions.id });
      await this.event(tx, 'logout_all', userId, meta, { revoked: rows.length });
      return rows.length;
    });
  }

  async listSessions(userId: string, currentSessionId: string): Promise<SessionSummary[]> {
    const now = this.now();
    const rows = await this.db.select().from(userSessions)
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt), gt(userSessions.expiresAt, now), gt(userSessions.idleExpiresAt, now)))
      .orderBy(desc(userSessions.createdAt)).limit(100);
    return rows.map((r) => ({ id: r.id, createdAt: r.createdAt.toISOString(), lastSeenAt: r.lastSeenAt.toISOString(), expiresAt: r.expiresAt.toISOString(), idleExpiresAt: r.idleExpiresAt.toISOString(), userAgent: r.userAgent, ip: r.ip, current: r.id === currentSessionId }));
  }

  /** Revokes one of the caller's OWN sessions. Anything else (unknown, foreign, already revoked) is 404. */
  async revokeSession(userId: string, sessionId: string, meta: ReqMeta): Promise<void> {
    await this.db.transaction(async (tx) => {
      const rows = await tx.update(userSessions).set({ revokedAt: this.now() }).where(and(eq(userSessions.id, sessionId), eq(userSessions.userId, userId), isNull(userSessions.revokedAt))).returning({ id: userSessions.id });
      if (!rows.length) throw new ProblemException(404, 'not_found', 'resource not found');
      await this.event(tx, 'session_revoked', userId, meta, { session_id: sessionId });
    });
  }

  // ------------------------------------------------------------------------------------------ password flows
  /** Verified accounts only: an unverified address never receives a reset link (answered exactly like an unknown address). */
  async forgotPassword(email: string, meta: ReqMeta): Promise<void> {
    if (!(await this.throttle.allowMail(this.mailKeys(email, meta)))) return;
    const [u] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!u || u.disabledAt || !u.passwordHash || !u.emailVerifiedAt) return;
    const token = await this.db.transaction(async (tx) => {
      const t = await this.issueToken(tx, u.id, 'password_reset');
      await this.event(tx, 'password_reset_requested', u.id, meta);
      return t;
    });
    const link = `${this.cfg.webOrigin}/reset-password?token=${token}`;
    await this.mailer.send({ to: u.email, kind: 'password_reset', subject: 'Reset your NEXUS password', text: `Reset your password: ${link}\nThe link expires in 1 hour and can be used once. If you did not ask for this, ignore this message.`, link, token });
  }

  async resetPassword(token: string, password: string, meta: ReqMeta): Promise<void> {
    const violation = passwordPolicyViolation(password);
    if (violation) throw new ProblemException(422, 'weak_password', violation);
    const now = this.now();
    // D3: the link must be live (and belong to a verified, enabled account) BEFORE any hashing is paid.
    const pre = await this.db.execute(sql`SELECT t.id FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ${hashToken(token)} AND t.kind = 'password_reset' AND t.used_at IS NULL AND t.expires_at > ${now}
        AND u.email_verified_at IS NOT NULL AND u.disabled_at IS NULL`);
    if (!pre.rows.length) throw INVALID_TOKEN();
    const hash = await this.hash(password, 'low');
    const userId = await this.db.transaction(async (tx) => {
      const [row] = await tx.update(authTokens).set({ usedAt: now })
        .where(and(eq(authTokens.tokenHash, hashToken(token)), eq(authTokens.kind, 'password_reset'), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now)))
        .returning({ userId: authTokens.userId });
      if (!row) throw INVALID_TOKEN();
      // Resetting never verifies an address: only verify-email does (an unverified account has no reset path at all).
      const done = await tx.update(users).set({ passwordHash: hash }).where(and(eq(users.id, row.userId), sql`${users.emailVerifiedAt} IS NOT NULL`)).returning({ id: users.id });
      if (!done.length) throw INVALID_TOKEN();
      await tx.update(authTokens).set({ usedAt: now }).where(and(eq(authTokens.userId, row.userId), isNull(authTokens.usedAt)));
      await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, row.userId), isNull(userSessions.revokedAt)));
      await this.event(tx, 'password_reset', row.userId, meta);
      return row.userId;
    });
    const email = await this.emailOf(userId);
    if (email) await this.throttle.clear(accountKey(email));
  }

  private async emailOf(userId: string): Promise<string | undefined> {
    const [u] = await this.db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
    return u?.email;
  }

  /** Verifies the current password, revokes every OTHER session and rotates the current one (new token, cookie, CSRF value). */
  async changePassword(auth: { userId: string; sessionId: string; email: string; name: string }, currentPassword: string, newPassword: string, meta: ReqMeta): Promise<IssuedSession> {
    const violation = passwordPolicyViolation(newPassword);
    if (violation) throw new ProblemException(422, 'weak_password', violation);
    const acct: ThrottleKey = { key: accountKey(auth.email), limit: LOGIN_ACCOUNT_LIMIT };
    await this.throttle.reserveAll([acct]); // reserved before the check: parallel guesses of the current password are bounded too
    const [u] = await this.db.select().from(users).where(eq(users.id, auth.userId)).limit(1);
    let ok = false;
    try {
      ok = !!u?.passwordHash && (await this.verify('change-verify', currentPassword, u.passwordHash));
    } catch (e) {
      if (e instanceof ProblemException && e.httpStatus === 503) await this.throttle.refund(acct.key, acct.limit);
      throw e;
    }
    if (!ok) {
      await this.event(this.db, 'password_change_failure', auth.userId, meta);
      throw new ProblemException(403, 'invalid_current_password', 'current password is incorrect');
    }
    const hash = await this.hash(newPassword, 'high');
    const now = this.now();
    const issued = await this.db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash: hash }).where(eq(users.id, auth.userId));
      await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, auth.userId), isNull(userSessions.revokedAt)));
      const s = await this.insertSession(tx, { id: auth.userId, email: auth.email, name: auth.name }, meta);
      await this.event(tx, 'password_changed', auth.userId, meta);
      return s;
    });
    await this.throttle.clear(acct.key);
    await this.mailer.send({ to: auth.email, kind: 'password_changed', subject: 'Your NEXUS password was changed', text: 'Your password was just changed. If this was not you, reset your password immediately.' });
    return issued;
  }
}
