import { scryptSync, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { api, bootApp, createSession, createUser, pools, type Booted } from './helpers.js';
import { DevMailer, hashPassword, type MailKind } from '../src/modules/identity/index.js';

const PW = 'correct horse battery staple';
let HASH: string;
let app: Booted;
let mailer: DevMailer;
const clock = { offset: 0, now: (): number => Date.now() + clock.offset };

interface Res { status: number; headers: Headers; json: any }
async function http(method: string, path: string, o: { body?: unknown; raw?: string; cookie?: string; csrf?: string; origin?: string; contentType?: string } = {}): Promise<Res> {
  const res = await fetch(`${app.url}/api/v1${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(o.body !== undefined || o.raw !== undefined ? { 'content-type': o.contentType ?? 'application/json' } : {}),
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.csrf ? { 'x-nexus-csrf': o.csrf } : {}),
      ...(o.origin ? { origin: o.origin } : {}),
    },
    ...(o.raw !== undefined ? { body: o.raw } : o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}
const login = (email: string, password = PW) => http('POST', '/auth/login', { body: { email, password } });
const cookieOf = (r: Res): string => r.headers.getSetCookie()[0]!.split(';')[0]!;
const tokenOf = (cookie: string): string => cookie.slice(cookie.indexOf('=') + 1);
const verified = () => createUser({ passwordHash: HASH, password: PW });
const events = async (userId: string) => (await pools.owner.query('SELECT * FROM auth_events WHERE user_id = $1 ORDER BY occurred_at', [userId])).rows as Array<{ event: string; ip: string | null; user_agent: string | null; request_id: string | null; data: unknown }>;
const lastMail = (to: string, kind: MailKind) => { const m = mailer.last(to, kind); if (!m) throw new Error(`no ${kind} mail for ${to}`); return m; };
const newEmail = () => `n-${uuidv7().slice(-12)}@example.test`;

beforeAll(async () => {
  HASH = await hashPassword(PW);
  app = await bootApp({ clock });
  mailer = app.app.get(DevMailer);
});
afterAll(async () => { await pools.owner.query(`DELETE FROM auth_throttle`); await app.close(); });
beforeEach(async () => { clock.offset = 0; await pools.owner.query(`DELETE FROM auth_throttle`); });
afterEach(() => { clock.offset = 0; });

describe('register -> verify -> login -> me -> logout', () => {
  it('runs the full flow through the dev mailer outbox', async () => {
    const email = newEmail();
    const reg = await http('POST', '/auth/register', { body: { email: email.toUpperCase(), password: PW, name: 'Ada' } });
    expect(reg.status).toBe(202);
    const mail = lastMail(email, 'verify_email'); // stored lowercased
    expect(mail.link).toMatch(/\/verify-email\?token=/);

    const early = await login(email);
    expect(early.status).toBe(403);
    expect(early.json.code).toBe('email_not_verified');

    expect((await http('POST', '/auth/verify-email', { body: { token: mail.token, password: PW } })).status).toBe(200);
    const ok = await login(email);
    expect(ok.status).toBe(200);
    expect(ok.json.user).toMatchObject({ email, name: 'Ada' });
    expect(typeof ok.json.csrfToken).toBe('string');
    const cookie = cookieOf(ok);

    const me = await http('GET', '/auth/me', { cookie });
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe(email);
    expect(me.json.csrfToken).toBe(ok.json.csrfToken);

    expect((await http('POST', '/auth/logout', { cookie, csrf: ok.json.csrfToken })).status).toBe(204);
    expect((await http('GET', '/auth/me', { cookie })).status).toBe(401);
    const ev = (await events(me.json.user.id)).map((e) => e.event);
    expect(ev).toEqual(expect.arrayContaining(['register', 'email_verified', 'login_failure', 'login_success', 'logout']));
  });

  it('login creates a NEW session each time', async () => {
    const u = await verified();
    const a = await login(u.email); const b = await login(u.email);
    expect(tokenOf(cookieOf(a))).not.toBe(tokenOf(cookieOf(b)));
    expect(a.json.csrfToken).not.toBe(b.json.csrfToken);
  });

  it('rejects unknown fields, bad JSON and wrong content type', async () => {
    expect((await http('POST', '/auth/register', { body: { email: newEmail(), password: PW, name: 'x', admin: true } })).status).toBe(422);
    expect((await http('POST', '/auth/login', { raw: '{not json' })).status).toBe(400);
    expect((await http('POST', '/auth/login', { raw: 'a=b', contentType: 'text/plain' })).status).toBe(415);
    const weak = await http('POST', '/auth/register', { body: { email: newEmail(), password: 'short', name: 'x' } });
    expect(weak.status).toBe(422);
    expect(weak.json.code).toBe('weak_password');
  });
});

describe('uniform responses (no enumeration)', () => {
  it('register: existing verified vs new address look identical, existing gets an account_exists mail', async () => {
    const u = await verified();
    const fresh = newEmail();
    const a = await http('POST', '/auth/register', { body: { email: u.email, password: PW, name: 'A' } });
    const b = await http('POST', '/auth/register', { body: { email: fresh, password: PW, name: 'B' } });
    expect(a.status).toBe(202); expect(b.status).toBe(202);
    expect(a.json).toEqual(b.json);
    expect(mailer.last(u.email, 'account_exists')).toBeTruthy();
    expect(mailer.last(u.email, 'verify_email')).toBeFalsy();
    expect(mailer.last(fresh, 'verify_email')).toBeTruthy();
  });

  it('login: wrong password and unknown user give the same status and body shape', async () => {
    const u = await verified();
    const a = await login(u.email, 'wrong password here');
    const b = await login(newEmail(), 'wrong password here');
    expect(a.status).toBe(401); expect(b.status).toBe(401);
    const strip = (j: any) => ({ ...j, request_id: undefined });
    expect(strip(a.json)).toEqual(strip(b.json));
    expect(a.json.detail).toBe('invalid email or password');
  });

  it('forgot-password and resend-verification answer 202 for known and unknown emails', async () => {
    const u = await verified();
    for (const path of ['/auth/forgot-password', '/auth/resend-verification']) {
      const a = await http('POST', path, { body: { email: u.email } });
      const b = await http('POST', path, { body: { email: newEmail() } });
      expect([a.status, b.status]).toEqual([202, 202]);
      expect(a.json).toEqual(b.json);
    }
  });
});

describe('throttling', () => {
  it('blocks an account after 5 failures with 429 + Retry-After, never hard-locks', async () => {
    const u = await verified();
    for (let i = 0; i < 5; i++) expect((await login(u.email, 'wrong password here')).status).toBe(401);
    const blocked = await login(u.email, 'wrong password here');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // even the correct password is delayed while blocked
    expect((await login(u.email)).status).toBe(429);
    clock.offset = 60_000; // delay elapsed: the account is usable again
    expect((await login(u.email)).status).toBe(200);
    expect((await events(u.id)).some((e) => e.event === 'login_throttled')).toBe(false); // throttled attempts have no user id
  });

  it('delay grows exponentially but is capped', async () => {
    const u = await verified();
    for (let i = 0; i < 5; i++) await login(u.email, 'wrong password here');
    const first = Number((await login(u.email)).headers.get('retry-after'));
    clock.offset = (first + 1) * 1000;
    await login(u.email, 'wrong password here'); // 6th failure doubles the delay
    const second = Number((await login(u.email)).headers.get('retry-after'));
    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThanOrEqual(900);
  });

  it('blocks an IP after 20 failures across different accounts', async () => {
    for (let i = 0; i < 20; i++) expect((await login(newEmail(), 'wrong password here')).status).toBe(401);
    const r = await login(newEmail(), 'wrong password here');
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
  }, 120_000);

  it('rate-limits mail endpoints silently (still 202, no mail)', async () => {
    const u = await verified();
    mailer.clear();
    for (let i = 0; i < 8; i++) expect((await http('POST', '/auth/forgot-password', { body: { email: u.email } })).status).toBe(202);
    expect(mailer.outbox.filter((m) => m.to === u.email && m.kind === 'password_reset').length).toBe(5);
  });
});

describe('session cookie', () => {
  it('development: HttpOnly, SameSite=Lax, Path=/, Max-Age=14d, no Secure', async () => {
    const u = await verified();
    const c = (await login(u.email)).headers.getSetCookie()[0]!;
    expect(c).toMatch(/^nexus_session=/);
    expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax'); expect(c).toContain('Path=/');
    expect(c).toContain(`Max-Age=${14 * 86400}`);
    expect(c).not.toContain('Secure'); expect(c).not.toContain('Domain');
  });

  it('production config: __Host- prefix and Secure', async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, S: process.env.NEXUS_SESSION_SECRET, O: process.env.NEXUS_WEB_ORIGIN, D: process.env.NEXUS_DEV_NO_AUTH, P: process.env.NEXUS_PROXY_SECRET };
    delete process.env.NEXUS_DEV_NO_AUTH; // a leftover dev flag is a startup error in production (by design)
    process.env.NODE_ENV = 'production';
    process.env.NEXUS_SESSION_SECRET = 'x'.repeat(48);
    process.env.NEXUS_WEB_ORIGIN = 'https://nexus.example.test';
    process.env.NEXUS_PROXY_SECRET = 'p'.repeat(48);
    const mailEnv = { NEXUS_MAIL_TRANSPORT: 'smtp', NEXUS_SMTP_HOST: 'smtp.example.test', NEXUS_SMTP_USER: 'u', NEXUS_SMTP_PASSWORD: 'p', NEXUS_MAIL_FROM: 'no-reply@example.test', NEXUS_ENCRYPTION_KEYS: `t1:${'k'.repeat(43)}=` }; // task 3.13: production also requires an encryption keyring (throwaway test key) // production refuses to start without a real mail transport (EMAIL-DELIVERY.md); the transport connects lazily
    Object.assign(process.env, mailEnv);
    let prod: Booted;
    try { prod = await bootApp(); } finally {
      for (const k of Object.keys(mailEnv)) delete process.env[k];
      for (const [k, v] of [['NODE_ENV', saved.NODE_ENV], ['NEXUS_SESSION_SECRET', saved.S], ['NEXUS_WEB_ORIGIN', saved.O], ['NEXUS_DEV_NO_AUTH', saved.D], ['NEXUS_PROXY_SECRET', saved.P]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    try {
      const u = await verified();
      const res = await fetch(`${prod.url}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PW }) });
      expect(res.status).toBe(200);
      const c = res.headers.getSetCookie()[0]!;
      expect(c).toMatch(/^__Host-nexus_session=/);
      expect(c).toContain('Secure'); expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax'); expect(c).not.toContain('Domain');
    } finally { await prod.close(); }
  });
});

describe('session lifetime', () => {
  it('idle expiry: no activity for 12h -> 401', async () => {
    const u = await verified();
    const s = await createSession(u.id);
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200);
    clock.offset = 11 * 3600_000;
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200); // slides the idle window
    clock.offset = 22 * 3600_000;
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200);
    clock.offset = 22 * 3600_000 + 13 * 3600_000;
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(401);
  });

  it('absolute expiry: session past its absolute limit -> 401 even when active', async () => {
    const u = await verified();
    const s = await createSession(u.id, { absoluteMs: 5 * 3600_000 });
    clock.offset = 4 * 3600_000;
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200);
    clock.offset = 6 * 3600_000;
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(401);
  });

  it('login sets idle 12h / absolute 14d in the database', async () => {
    const u = await verified();
    await login(u.email);
    const r = await pools.owner.query('SELECT idle_expires_at, expires_at, created_at, ip, user_agent FROM user_sessions WHERE user_id = $1', [u.id]);
    const row = r.rows[0];
    expect(row.expires_at.getTime() - row.created_at.getTime()).toBe(14 * 86400_000);
    expect(row.idle_expires_at.getTime() - row.created_at.getTime()).toBe(12 * 3600_000);
    expect(row.ip).toBeTruthy();
  });

  it('revoked session -> 401; disabled user -> 401 (session and login)', async () => {
    const u = await verified();
    const s = await createSession(u.id);
    await pools.owner.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [s.sessionId]);
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(401);

    const d = await verified();
    const ds = await createSession(d.id);
    expect((await api(app.url, 'GET', '/auth/me', { session: ds })).status).toBe(200);
    await pools.owner.query('UPDATE users SET disabled_at = now() WHERE id = $1', [d.id]);
    expect((await api(app.url, 'GET', '/auth/me', { session: ds })).status).toBe(401);
    const l = await login(d.email);
    expect(l.status).toBe(401);
    expect(l.json.detail).toBe('invalid email or password');
  });
});

describe('CSRF', () => {
  it('state-changing requests need X-Nexus-CSRF and an allowed Origin', async () => {
    const u = await verified();
    const s = await createSession(u.id);
    const noHeader = await api(app.url, 'POST', '/auth/logout-all', { session: s, csrf: false });
    expect(noHeader.status).toBe(403); expect(noHeader.json.code).toBe('csrf_failed');
    expect((await api(app.url, 'POST', '/auth/logout-all', { session: s, csrf: 'wrong' })).status).toBe(403);
    expect((await api(app.url, 'POST', '/auth/logout-all', { session: s, origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200); // still alive after the rejected attempts
    const good = await api(app.url, 'POST', '/auth/logout-all', { session: s, origin: 'http://localhost:3000' });
    expect(good.status).toBe(204);
    expect(good.headers.getSetCookie()[0]).toContain('Max-Age=0');
  });

  it('unauthenticated access to protected routes is 401', async () => {
    expect((await http('GET', '/auth/me')).status).toBe(401);
    expect((await http('POST', '/auth/logout', {})).status).toBe(401);
    expect((await http('GET', '/auth/sessions')).status).toBe(401);
  });
});

describe('tokens: verification and reset', () => {
  it('verification token is single use and expires after 24h', async () => {
    const e1 = newEmail();
    await http('POST', '/auth/register', { body: { email: e1, password: PW, name: 'V' } });
    const t1 = lastMail(e1, 'verify_email').token;
    expect((await http('POST', '/auth/verify-email', { body: { token: t1, password: PW } })).status).toBe(200);
    const again = await http('POST', '/auth/verify-email', { body: { token: t1, password: PW } });
    expect(again.status).toBe(400); expect(again.json.code).toBe('invalid_token');

    const e2 = newEmail();
    await http('POST', '/auth/register', { body: { email: e2, password: PW, name: 'V' } });
    const t2 = lastMail(e2, 'verify_email').token;
    clock.offset = 25 * 3600_000;
    expect((await http('POST', '/auth/verify-email', { body: { token: t2, password: PW } })).status).toBe(400);
    clock.offset = 0;
    expect((await http('POST', '/auth/verify-email', { body: { token: 'z'.repeat(43), password: PW } })).status).toBe(400);
  });

  it('resend-verification issues a fresh token and supersedes the old one', async () => {
    const e = newEmail();
    await http('POST', '/auth/register', { body: { email: e, password: PW, name: 'V' } });
    const t1 = lastMail(e, 'verify_email').token;
    await http('POST', '/auth/resend-verification', { body: { email: e } });
    const t2 = lastMail(e, 'verify_email').token;
    expect(t2).not.toBe(t1);
    expect((await http('POST', '/auth/verify-email', { body: { token: t1, password: PW } })).status).toBe(400);
    expect((await http('POST', '/auth/verify-email', { body: { token: t2, password: PW } })).status).toBe(200);
  });

  it('password reset: single use, revokes ALL sessions, new password works, old does not', async () => {
    const u = await verified();
    const s1 = await createSession(u.id); const s2 = await createSession(u.id);
    expect((await http('POST', '/auth/forgot-password', { body: { email: u.email } })).status).toBe(202);
    const token = lastMail(u.email, 'password_reset').token!;
    const weak = await http('POST', '/auth/reset-password', { body: { token, password: 'short' } });
    expect(weak.status).toBe(422);
    const ok = await http('POST', '/auth/reset-password', { body: { token, password: 'a brand new passphrase' } });
    expect(ok.status).toBe(200);
    for (const s of [s1, s2]) expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(401);
    expect((await http('POST', '/auth/reset-password', { body: { token, password: 'another new passphrase' } })).status).toBe(400);
    expect((await login(u.email)).status).toBe(401);
    expect((await login(u.email, 'a brand new passphrase')).status).toBe(200);
    expect((await events(u.id)).map((e) => e.event)).toEqual(expect.arrayContaining(['password_reset_requested', 'password_reset']));
  });

  it('reset token expires after 1h', async () => {
    const u = await verified();
    await http('POST', '/auth/forgot-password', { body: { email: u.email } });
    const token = lastMail(u.email, 'password_reset').token!;
    clock.offset = 61 * 60_000;
    expect((await http('POST', '/auth/reset-password', { body: { token, password: 'a brand new passphrase' } })).status).toBe(400);
  });
});

describe('change-password', () => {
  it('revokes other sessions and rotates the current one', async () => {
    const u = await verified();
    const l = await login(u.email);
    const cookie = cookieOf(l);
    const other = await createSession(u.id);
    const wrong = await http('POST', '/auth/change-password', { cookie, csrf: l.json.csrfToken, body: { currentPassword: 'not my password', newPassword: 'a brand new passphrase' } });
    expect(wrong.status).toBe(403);
    expect((await http('GET', '/auth/me', { cookie })).status).toBe(200);

    const ch = await http('POST', '/auth/change-password', { cookie, csrf: l.json.csrfToken, body: { currentPassword: PW, newPassword: 'a brand new passphrase' } });
    expect(ch.status).toBe(200);
    const newCookie = cookieOf(ch);
    expect(newCookie).not.toBe(cookie);
    expect(ch.json.csrfToken).not.toBe(l.json.csrfToken);
    expect((await http('GET', '/auth/me', { cookie })).status).toBe(401);
    expect((await api(app.url, 'GET', '/auth/me', { session: other })).status).toBe(401);
    expect((await http('GET', '/auth/me', { cookie: newCookie })).status).toBe(200);
    expect((await http('POST', '/auth/logout-all', { cookie: newCookie, csrf: l.json.csrfToken })).status).toBe(403); // old CSRF value is dead
    expect((await login(u.email, 'a brand new passphrase')).status).toBe(200);
  });
});

describe('sessions list / delete', () => {
  it('lists only own active sessions without secrets; cannot delete another user\'s session', async () => {
    const a = await verified(); const b = await verified();
    const a1 = await createSession(a.id); const a2 = await createSession(a.id); const b1 = await createSession(b.id);
    const list = await api(app.url, 'GET', '/auth/sessions', { session: a1 });
    expect(list.status).toBe(200);
    const ids = list.json.sessions.map((s: any) => s.id).sort();
    expect(ids).toEqual([a1.sessionId, a2.sessionId].sort());
    expect(list.json.sessions.find((s: any) => s.id === a1.sessionId).current).toBe(true);
    expect(JSON.stringify(list.json)).not.toMatch(/token/i);
    expect(JSON.stringify(list.json)).not.toContain(a1.token);

    expect((await api(app.url, 'DELETE', `/auth/sessions/${b1.sessionId}`, { session: a1 })).status).toBe(404);
    expect((await api(app.url, 'GET', '/auth/me', { session: b1 })).status).toBe(200);
    expect((await api(app.url, 'DELETE', `/auth/sessions/${uuidv7()}`, { session: a1 })).status).toBe(404);
    expect((await api(app.url, 'DELETE', '/auth/sessions/not-a-uuid', { session: a1 })).status).toBe(404);

    expect((await api(app.url, 'DELETE', `/auth/sessions/${a2.sessionId}`, { session: a1 })).status).toBe(204);
    expect((await api(app.url, 'GET', '/auth/me', { session: a2 })).status).toBe(401);
    expect((await api(app.url, 'DELETE', `/auth/sessions/${a2.sessionId}`, { session: a1 })).status).toBe(404);
  });
});

describe('transparent rehash', () => {
  it('upgrades a hash with weaker scrypt parameters after a successful login', async () => {
    const salt = randomBytes(16);
    const key = scryptSync(PW.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 });
    const weak = `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
    const u = await createUser({ passwordHash: weak });
    expect((await login(u.email)).status).toBe(200);
    const row = (await pools.owner.query('SELECT password_hash FROM users WHERE id = $1', [u.id])).rows[0];
    expect(row.password_hash).toMatch(/^scrypt\$131072\$8\$1\$/);
    expect((await login(u.email)).status).toBe(200);
  });
});

describe('secrets never leak', () => {
  it('responses and auth_events contain no passwords, tokens or hashes', async () => {
    const email = newEmail();
    const secretPw = 'Sup3r-secret passphrase!!';
    await http('POST', '/auth/register', { body: { email, password: secretPw, name: 'L' } });
    const vt = lastMail(email, 'verify_email').token!;
    await http('POST', '/auth/verify-email', { body: { token: vt, password: secretPw } });
    const l = await login(email, secretPw);
    const cookie = cookieOf(l);
    await login(email, 'wrong password here');
    await http('POST', '/auth/forgot-password', { body: { email } });
    const rt = lastMail(email, 'password_reset').token!;
    const sess = await http('GET', '/auth/sessions', { cookie });
    const me = await http('GET', '/auth/me', { cookie });
    const userId = l.json.user.id as string;

    const bodies = JSON.stringify([l.json, sess.json, me.json]);
    for (const secret of [secretPw, vt, rt, tokenOf(cookie), 'scrypt$']) expect(bodies).not.toContain(secret);
    const ev = JSON.stringify(await events(userId));
    for (const secret of [secretPw, vt, rt, tokenOf(cookie), 'scrypt$', 'password_hash', 'token_hash']) expect(ev).not.toContain(secret);

    const evs = await events(userId);
    const success = evs.find((e) => e.event === 'login_success')!;
    expect(success.ip).toBeTruthy(); expect(success.request_id).toBeTruthy(); expect(success.user_agent).toBeTruthy();
    expect(evs.find((e) => e.event === 'login_failure')).toBeTruthy();

    const stored = (await pools.owner.query(`SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1 AND encode(token_hash, 'escape') LIKE '%' || $2 || '%'`, [userId, vt])).rows[0];
    expect(stored.n).toBe(0); // only hashes are stored
  });
});
