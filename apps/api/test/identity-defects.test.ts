// Part 2 authentication review defects D1 to D4 (docs/PHASE2-SECURITY-REMEDIATION.md): client IP attribution, pre-registration hijack,
// hashing cost / saturation, atomic login throttling. All ids are unique per test; only own rows are touched.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { bootApp, createSession, createUser, pools, api, type Booted } from './helpers.js';
import { DevMailer, ThrottleService, accountKey, hashPassword, type MailKind } from '../src/modules/identity/index.js';
import { hashLimiter } from '../src/modules/identity/hash-limiter.js';
import { DEV_PROXY_SECRET } from '../src/modules/platform/config.js';

const PW = 'correct horse battery staple';
let HASH: string;
let app: Booted;
let mailer: DevMailer;

interface Res { status: number; headers: Headers; json: any }
async function http(method: string, path: string, o: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  const res = await fetch(`${app.url}/api/v1${path}`, {
    method,
    headers: { accept: 'application/json', ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}

const r255 = (): number => Math.floor(Math.random() * 254) + 1;
const freshIp = (): string => `10.${r255()}.${r255()}.${r255()}`;
const vouch = (ip: string): Record<string, string> => ({ 'x-nexus-proxy-auth': DEV_PROXY_SECRET, 'x-nexus-client-ip': ip });
const newEmail = (p = 'd'): string => `${p}-${uuidv7().slice(-12)}@example.test`;

const register = (email: string, password: string, name = 'Reg', ip = freshIp()) => http('POST', '/auth/register', { body: { email, password, name }, headers: vouch(ip) });
const verifyEmail = (token: string, password: string, ip = freshIp()) => http('POST', '/auth/verify-email', { body: { token, password }, headers: vouch(ip) });
const login = (email: string, password = PW, ip: string | null = freshIp()) => http('POST', '/auth/login', { body: { email, password }, ...(ip ? { headers: vouch(ip) } : {}) });
const tokenFor = (email: string): string => { const m = mailer.last(email, 'verify_email'); if (!m?.token) throw new Error(`no verify mail for ${email}`); return m.token; };
const mails = (email: string, kind: MailKind): number => mailer.outbox.filter((m) => m.to === email && m.kind === kind).length;
const userRow = async (email: string) => (await pools.owner.query('SELECT id, password_hash, email_verified_at, name FROM users WHERE email = $1', [email])).rows[0] as { id: string; password_hash: string | null; email_verified_at: Date | null; name: string } | undefined;
const throttleRow = async (key: string) => (await pools.owner.query('SELECT failures, blocked_until FROM auth_throttle WHERE key = $1', [key])).rows[0] as { failures: number; blocked_until: Date | null } | undefined;
const verified = () => createUser({ passwordHash: HASH, password: PW });

beforeAll(async () => {
  HASH = await hashPassword(PW);
  app = await bootApp();
  mailer = app.app.get(DevMailer);
});
afterAll(async () => { await app.close(); });
afterEach(() => { hashLimiter.configure({ maxConcurrent: 2, maxQueue: 20 }); vi.restoreAllMocks(); });

// ====================================================================================================================== D1
describe('D1 client IP attribution', () => {
  it('25 failed logins attributed to IP A block A, not IP B, and not another account from B', async () => {
    const A = freshIp(); const B = freshIp();
    const bystander = await verified();
    for (let i = 0; i < 25; i++) {
      const r = await login(newEmail('nobody'), 'wrong password here', A);
      expect(r.status).toBe(i < 20 ? 401 : 429);
    }
    expect((await login(bystander.email, PW, A)).status).toBe(429); // A is delayed even for a good account
    expect((await login(bystander.email, PW, B)).status).toBe(200);
    expect((await throttleRow(`ip:${B}`))?.failures ?? 0).toBe(0); // reserved and refunded on success
  }, 120_000);

  it('failures of one account from IP A only affect the account (its own limit), never B in general', async () => {
    const A = freshIp(); const B = freshIp();
    const u = await verified(); const other = await verified();
    for (let i = 0; i < 2; i++) expect((await login(u.email, 'wrong password here', A)).status).toBe(401);
    expect((await login(u.email, PW, B)).status).toBe(200); // 2 < account limit 5: B is fine
    expect((await login(other.email, PW, B)).status).toBe(200);
    for (let i = 0; i < 5; i++) await login(u.email, 'wrong password here', A);
    const blocked = await login(u.email, PW, B);
    expect(blocked.status).toBe(429); // account limit, by design (account-level throttle, no hard lock)
    expect((await login(other.email, PW, B)).status).toBe(200);
  }, 60_000);

  it('a wrong proxy secret makes X-Nexus-Client-IP ignored (the socket address is used)', async () => {
    const claimed = freshIp();
    const u = await verified();
    const r = await login(u.email, 'wrong password here', null);
    expect(r.status).not.toBe(200);
    const res = await http('POST', '/auth/login', { body: { email: u.email, password: 'wrong password here' }, headers: { 'x-nexus-proxy-auth': 'not-the-secret-0123456789-0123456789-0123456789', 'x-nexus-client-ip': claimed } });
    expect([401, 429]).toContain(res.status);
    expect(await throttleRow(`ip:${claimed}`)).toBeUndefined();
    const ev = (await pools.owner.query(`SELECT ip FROM auth_events WHERE user_id = $1 AND event = 'login_failure'`, [u.id])).rows as Array<{ ip: string | null }>;
    expect(ev.length).toBeGreaterThan(0);
    for (const e of ev) { expect(e.ip).toBeTruthy(); expect(e.ip).not.toBe(claimed); }
  });

  it('an invalid or missing client IP header (valid secret) is unattributed: no address key is ever created', async () => {
    const throttle = app.app.get(ThrottleService);
    const keys: string[] = [];
    const orig = throttle.reserve.bind(throttle);
    vi.spyOn(throttle, 'reserve').mockImplementation(async (key: string, limit: number) => { keys.push(key); return orig(key, limit); });
    const u = await verified();
    const secretOnly = { 'x-nexus-proxy-auth': DEV_PROXY_SECRET };
    for (const headers of [{ ...secretOnly, 'x-nexus-client-ip': 'not-an-ip' }, { ...secretOnly, 'x-nexus-client-ip': '999.1.1.1' }, secretOnly]) {
      await http('POST', '/auth/login', { body: { email: u.email, password: 'wrong password here' }, headers });
      await http('POST', '/auth/forgot-password', { body: { email: u.email }, headers });
      await http('POST', '/auth/resend-verification', { body: { email: u.email }, headers });
      await http('POST', '/auth/register', { body: { email: newEmail('un'), password: PW, name: 'x' }, headers });
    }
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k, k).toMatch(/^(acct|mail):[0-9a-f]{64}$/);
    // and the audit row records no address for an unattributed caller
    const ev = (await pools.owner.query(`SELECT ip FROM auth_events WHERE user_id = $1 AND event = 'login_failure'`, [u.id])).rows as Array<{ ip: string | null }>;
    expect(ev.length).toBeGreaterThan(0);
    for (const e of ev) expect(e.ip).toBeNull();
  }, 60_000);

  it('auth_events.ip and user_sessions.ip record the vouched address, not the web server', async () => {
    const ip = freshIp();
    const u = await verified();
    expect((await login(u.email, PW, ip)).status).toBe(200);
    const ev = (await pools.owner.query(`SELECT host(ip) AS ip FROM auth_events WHERE user_id = $1 AND event = 'login_success'`, [u.id])).rows[0];
    expect(ev.ip).toBe(ip);
    const s = (await pools.owner.query(`SELECT host(ip) AS ip FROM user_sessions WHERE user_id = $1`, [u.id])).rows[0];
    expect(s.ip).toBe(ip);
    const v6 = '2001:db8::' + (1 + Math.floor(Math.random() * 60000)).toString(16);
    expect((await login(u.email, PW, v6)).status).toBe(200);
    const e6 = (await pools.owner.query(`SELECT host(ip) AS ip FROM auth_events WHERE user_id = $1 AND event = 'login_success' ORDER BY occurred_at DESC LIMIT 1`, [u.id])).rows[0];
    expect(e6.ip).toBe(v6);
  });

  it('the mail budget per address is isolated per IP', async () => {
    const A = freshIp(); const B = freshIp();
    const throttle = app.app.get(ThrottleService);
    for (let i = 0; i < 31; i++) expect((await http('POST', '/auth/forgot-password', { body: { email: newEmail('fp') }, headers: vouch(A) })).status).toBe(202);
    expect(await throttle.retryAfterSeconds(`mail:${A}`)).toBeGreaterThan(0);
    expect(await throttle.retryAfterSeconds(`mail:${B}`)).toBe(0);
    const u = await verified();
    mailer.clear();
    expect((await http('POST', '/auth/forgot-password', { body: { email: u.email }, headers: vouch(A) })).status).toBe(202);
    expect(mails(u.email, 'password_reset')).toBe(0); // A is out of budget: silent skip, still 202
    expect((await http('POST', '/auth/forgot-password', { body: { email: u.email }, headers: vouch(B) })).status).toBe(202);
    expect(mails(u.email, 'password_reset')).toBe(1); // B is unaffected
  }, 60_000);
});

// ====================================================================================================================== D2
describe('D2 pre-registration hijack: the original account owner cannot lose control', () => {
  const ATTACKER = 'attacker chosen passphrase';
  const VICTIM = 'victim chosen passphrase!';

  it('an unverified row never holds a usable credential', async () => {
    const email = newEmail('v');
    await register(email, ATTACKER);
    const row = (await userRow(email))!;
    expect(row.password_hash).toBeNull();
    expect(row.email_verified_at).toBeNull();
    const tok = (await pools.owner.query(`SELECT pending_password_hash FROM auth_tokens WHERE user_id = $1`, [row.id])).rows[0];
    expect(tok.pending_password_hash).toMatch(/^scrypt\$/);
  });

  it('(a) attacker registers victim@x with A; victim registers with B and verifies: A cannot log in, B can', async () => {
    const email = newEmail('v');
    expect((await register(email, ATTACKER, 'Mallory')).status).toBe(202);
    const t1 = tokenFor(email);
    expect((await register(email, VICTIM, 'Victim')).status).toBe(202);
    const t2 = tokenFor(email);
    expect(t2).not.toBe(t1);
    // the attacker's older link is dead, with either password
    for (const pw of [ATTACKER, VICTIM]) expect((await verifyEmail(t1, pw)).json.code).toBe('invalid_token');
    expect((await verifyEmail(t2, VICTIM)).status).toBe(200);
    expect((await login(email, ATTACKER)).status).toBe(401);
    const ok = await login(email, VICTIM);
    expect(ok.status).toBe(200);
    expect(ok.json.user.name).toBe('Victim');
  });

  it('(b) victim registers with B, attacker re-registers with A before verification: the link in the victim mailbox cannot activate A', async () => {
    const email = newEmail('v');
    await register(email, VICTIM, 'Victim');
    const t1 = tokenFor(email);
    await register(email, ATTACKER, 'Mallory'); // the mail goes to the victim's mailbox and carries a token bound to A
    const t2 = tokenFor(email);
    expect(t2).not.toBe(t1);
    // the victim cannot be tricked into activating A: they do not know A, and B does not match the token's credential
    expect((await verifyEmail(t2, VICTIM)).status).toBe(400);
    expect((await verifyEmail(t1, VICTIM)).status).toBe(400); // superseded
    let row = (await userRow(email))!;
    expect(row.email_verified_at).toBeNull();
    expect(row.password_hash).toBeNull();
    // the attacker never receives a token (it is mailed to the victim), and while unverified there is no session path for A
    expect((await login(email, ATTACKER)).status).toBe(403); // the account waits for verification; no session is issued
    expect((await pools.owner.query('SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1', [row.id])).rows[0].n).toBe(0);
    // recovery: the victim simply registers again with their own password, and A is gone for good
    await register(email, VICTIM, 'Victim');
    const t3 = tokenFor(email);
    expect((await verifyEmail(t2, ATTACKER)).status).toBe(400); // even the holder of A cannot use the old link
    expect((await verifyEmail(t3, VICTIM)).status).toBe(200);
    row = (await userRow(email))!;
    expect(row.email_verified_at).not.toBeNull();
    expect((await login(email, ATTACKER)).status).toBe(401);
    expect((await login(email, VICTIM)).status).toBe(200);
  });

  it('a verification fails with the credential of a different registration, and stays failed', async () => {
    const email = newEmail('v');
    await register(email, ATTACKER);
    const t = tokenFor(email);
    expect((await verifyEmail(t, VICTIM)).json.code).toBe('invalid_token');
    expect((await verifyEmail(t, 'x'.repeat(30))).status).toBe(400);
    expect((await userRow(email))!.email_verified_at).toBeNull();
    expect((await verifyEmail(t, ATTACKER)).status).toBe(200); // whoever knows the password submitted WITH this token (and holds the mail) owns the account
  });

  it('attacker re-registering many times: only the freshest registration is ever redeemable; a throttled request changes nothing', async () => {
    const email = newEmail('v');
    const tokens: string[] = [];
    for (let i = 0; i < 4; i++) { await register(email, `${ATTACKER} ${i}`); tokens.push(tokenFor(email)); }
    await register(email, VICTIM, 'Victim'); tokens.push(tokenFor(email)); // 5th use of the mail budget
    const before = (await pools.owner.query(`SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1 AND used_at IS NULL`, [(await userRow(email))!.id])).rows[0].n;
    expect(before).toBe(1);
    await register(email, `${ATTACKER} later`); // 6th: over the mail budget, silently skipped and must not touch the pending credential
    expect(tokenFor(email)).toBe(tokens[4]);
    for (let i = 0; i < 4; i++) expect((await verifyEmail(tokens[i]!, `${ATTACKER} ${i}`)).status).toBe(400);
    expect((await verifyEmail(tokens[4]!, `${ATTACKER} later`)).status).toBe(400);
    expect((await verifyEmail(tokens[4]!, VICTIM)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login(email, `${ATTACKER} ${i}`)).status).toBe(401);
    expect((await login(email, VICTIM)).status).toBe(200);
  }, 60_000);

  it('verification revokes every session of the row and consumes every other token', async () => {
    const email = newEmail('v');
    await register(email, VICTIM);
    const t = tokenFor(email);
    const row = (await userRow(email))!;
    const planted = await createSession(row.id); // e.g. something an earlier party managed to attach
    expect([200, 403]).toContain((await api(app.url, 'GET', '/auth/me', { session: planted })).status); // alive (guards may refuse unverified users with 403)
    const resetTokenId = uuidv7();
    await pools.owner.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'password_reset', $3, now() + interval '1 hour')`, [resetTokenId, row.id, Buffer.from(uuidv7())]);
    expect((await verifyEmail(t, VICTIM)).status).toBe(200);
    expect((await api(app.url, 'GET', '/auth/me', { session: planted })).status).toBe(401);
    const left = (await pools.owner.query('SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1 AND used_at IS NULL', [row.id])).rows[0].n;
    expect(left).toBe(0);
  });

  it('tokens are single use, and a repeated redemption cannot re-activate anything', async () => {
    const email = newEmail('v');
    await register(email, VICTIM);
    const t = tokenFor(email);
    const results = await Promise.all([verifyEmail(t, VICTIM), verifyEmail(t, VICTIM), verifyEmail(t, VICTIM)]);
    expect(results.filter((r) => r.status === 200).length).toBe(1);
    expect(results.filter((r) => r.status === 400).length).toBe(2);
    const before = (await userRow(email))!;
    expect((await verifyEmail(t, VICTIM)).status).toBe(400);
    expect((await userRow(email))!.password_hash).toBe(before.password_hash);
  });

  it('a verified account is never modified by any register call', async () => {
    const email = newEmail('v');
    await register(email, VICTIM, 'Victim');
    await verifyEmail(tokenFor(email), VICTIM);
    const before = (await userRow(email))!;
    const s = await createSession(before.id);
    const tokensBefore = (await pools.owner.query('SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1', [before.id])).rows[0].n;
    mailer.clear();
    for (let i = 0; i < 3; i++) expect((await register(email, `${ATTACKER} ${i}`, 'Mallory')).status).toBe(202);
    const after = (await userRow(email))!;
    expect(after).toEqual(before); // hash, name, verification untouched
    expect((await pools.owner.query('SELECT count(*)::int AS n FROM auth_tokens WHERE user_id = $1', [before.id])).rows[0].n).toBe(tokensBefore);
    expect((await api(app.url, 'GET', '/auth/me', { session: s })).status).toBe(200); // sessions untouched
    expect(mails(email, 'account_exists')).toBe(3);
    expect(mails(email, 'verify_email')).toBe(0);
    expect((await login(email, VICTIM)).status).toBe(200);
    expect((await login(email, `${ATTACKER} 0`)).status).toBe(401);
  }, 60_000);

  it('register answers 202 with the same body for new, unverified and verified addresses', async () => {
    const fresh = newEmail('v'); const pending = newEmail('v'); const done = await verified();
    await register(pending, VICTIM);
    const a = await register(fresh, VICTIM); const b = await register(pending, VICTIM); const c = await register(done.email, VICTIM);
    expect([a.status, b.status, c.status]).toEqual([202, 202, 202]);
    expect(a.json).toEqual(b.json); expect(b.json).toEqual(c.json);
  });

  it('resend-verification re-sends the latest pending registration WITHOUT changing its credential', async () => {
    const email = newEmail('v');
    await register(email, VICTIM);
    const t1 = tokenFor(email);
    const id = (await userRow(email))!.id;
    const pendingHash = async () => (await pools.owner.query(`SELECT pending_password_hash FROM auth_tokens WHERE user_id = $1 AND used_at IS NULL`, [id])).rows.map((x) => x.pending_password_hash);
    const h1 = await pendingHash();
    await http('POST', '/auth/resend-verification', { body: { email }, headers: vouch(freshIp()) });
    const t2 = tokenFor(email);
    expect(t2).not.toBe(t1);
    expect(await pendingHash()).toEqual(h1);
    expect((await verifyEmail(t1, VICTIM)).status).toBe(400);
    expect((await verifyEmail(t2, ATTACKER)).status).toBe(400); // cannot adopt a new credential
    expect((await verifyEmail(t2, VICTIM)).status).toBe(200);
  });

  it('resend after an attacker re-registration carries the ATTACKER credential, so the victim still cannot be forced onto it', async () => {
    const email = newEmail('v');
    await register(email, VICTIM);
    await register(email, ATTACKER);
    await http('POST', '/auth/resend-verification', { body: { email }, headers: vouch(freshIp()) });
    const t = tokenFor(email);
    expect((await verifyEmail(t, VICTIM)).status).toBe(400);
    expect((await userRow(email))!.email_verified_at).toBeNull();
  });

  it('resend-verification and register mail for a VERIFIED address never produce a verification link', async () => {
    const u = await verified();
    mailer.clear();
    await http('POST', '/auth/resend-verification', { body: { email: u.email }, headers: vouch(freshIp()) });
    expect(mails(u.email, 'verify_email')).toBe(0);
  });

  it('reset-password for an unverified account is refused uniformly (no mail, no token redemption, no verification)', async () => {
    const email = newEmail('v');
    await register(email, ATTACKER);
    mailer.clear();
    const known = await http('POST', '/auth/forgot-password', { body: { email }, headers: vouch(freshIp()) });
    const unknown = await http('POST', '/auth/forgot-password', { body: { email: newEmail('v') }, headers: vouch(freshIp()) });
    expect(known.status).toBe(202); expect(known.json).toEqual(unknown.json);
    expect(mails(email, 'password_reset')).toBe(0);
    // even a reset token that somehow exists for an unverified row is useless
    const row = (await userRow(email))!;
    const raw = 'planted-reset-token-' + uuidv7();
    const { hashToken } = await import('../src/modules/platform/index.js');
    await pools.owner.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'password_reset', $3, now() + interval '1 hour')`, [uuidv7(), row.id, hashToken(raw)]);
    const res = await http('POST', '/auth/reset-password', { body: { token: raw, password: 'a brand new passphrase' } });
    expect(res.status).toBe(400); expect(res.json.code).toBe('invalid_token');
    const after = (await userRow(email))!;
    expect(after.email_verified_at).toBeNull(); expect(after.password_hash).toBeNull();
  });

  it('legacy verification tokens (no pending credential) can no longer verify', async () => {
    const u = await createUser({ verified: false, passwordHash: HASH, password: PW });
    const raw = 'legacy-verify-token-' + uuidv7();
    const { hashToken } = await import('../src/modules/platform/index.js');
    await pools.owner.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'email_verify', $3, now() + interval '1 hour')`, [uuidv7(), u.id, hashToken(raw)]);
    expect((await verifyEmail(raw, PW)).status).toBe(400);
    expect((await userRow(u.email))!.email_verified_at).toBeNull();
  });

  it('wrong passwords on a verification link are throttled per account (the link cannot be used to guess the credential)', async () => {
    const email = newEmail('v');
    await register(email, VICTIM);
    const t = tokenFor(email);
    for (let i = 0; i < 5; i++) expect((await verifyEmail(t, `wrong guess number ${i}`)).status).toBe(400);
    const blocked = await verifyEmail(t, VICTIM);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await userRow(email))!.email_verified_at).toBeNull();
  }, 60_000);
});

// ====================================================================================================================== D3
describe('D3 hashing cost: budget before hash, bounded concurrency, 503 when saturated', () => {
  it('a burst of 50 concurrent registers never exceeds 2 concurrent hashes and logins stay responsive', async () => {
    const u = await verified();
    hashLimiter.resetStats();
    const burst = Array.from({ length: 50 }, () => register(newEmail('b'), PW));
    await new Promise((r) => setTimeout(r, 150)); // let the burst reach the hashing stage
    const t0 = Date.now();
    const l = await login(u.email, PW);
    const loginMs = Date.now() - t0;
    const results = await Promise.all(burst);
    const st = hashLimiter.stats();
    expect(st.peak).toBeLessThanOrEqual(2);
    expect(st.running).toBe(0);
    for (const r of results) expect([202, 503]).toContain(r.status);
    expect(results.filter((r) => r.status === 202).length).toBeGreaterThanOrEqual(2);
    expect(l.status).toBe(200);
    expect(loginMs).toBeLessThan(8000);
  }, 120_000);

  it('a saturated queue answers 503 with Retry-After, uniformly, and recovers', async () => {
    hashLimiter.configure({ maxConcurrent: 1, maxQueue: 2 });
    hashLimiter.resetStats();
    const results = await Promise.all(Array.from({ length: 12 }, () => register(newEmail('s'), PW)));
    const busy = results.filter((r) => r.status === 503);
    expect(busy.length).toBeGreaterThan(0);
    for (const r of busy) { expect(r.headers.get('retry-after')).toBe('2'); expect(r.json.code).toBe('busy'); }
    expect(hashLimiter.stats().peak).toBeLessThanOrEqual(1);
    hashLimiter.configure({ maxConcurrent: 2, maxQueue: 20 });
    expect((await register(newEmail('s'), PW)).status).toBe(202);
  }, 120_000);

  it('a request that is over the mail budget does no hashing at all', async () => {
    const email = newEmail('t');
    const ip = freshIp();
    for (let i = 0; i < 5; i++) await register(email, PW, 'x', ip);
    hashLimiter.resetStats();
    expect((await register(email, PW, 'x', ip)).status).toBe(202);
    expect(hashLimiter.stats().started.hash ?? 0).toBe(0);
  }, 60_000);

  it('reset-password with an unknown, expired or used token does no hashing; a valid one hashes once', async () => {
    const u = await verified();
    hashLimiter.resetStats();
    expect((await http('POST', '/auth/reset-password', { body: { token: 'z'.repeat(43), password: 'a brand new passphrase' } })).status).toBe(400);
    expect(hashLimiter.stats().started.hash ?? 0).toBe(0);
    await http('POST', '/auth/forgot-password', { body: { email: u.email }, headers: vouch(freshIp()) });
    const token = mailer.last(u.email, 'password_reset')!.token!;
    expect((await http('POST', '/auth/reset-password', { body: { token, password: 'a brand new passphrase' } })).status).toBe(200);
    expect(hashLimiter.stats().started.hash).toBe(1);
    hashLimiter.resetStats();
    expect((await http('POST', '/auth/reset-password', { body: { token, password: 'another brand new passphrase' } })).status).toBe(400); // used
    expect(hashLimiter.stats().started.hash ?? 0).toBe(0);
  }, 60_000);
});

// ====================================================================================================================== D4
describe('D4 atomic login throttling', () => {
  it('200 parallel wrong-password logins for one account run at most 5 verifications; the rest are 429 + Retry-After', async () => {
    const u = await verified();
    hashLimiter.resetStats();
    const results = await Promise.all(Array.from({ length: 200 }, () => login(u.email, 'wrong password here', freshIp())));
    const verifications = hashLimiter.stats().started['login-verify'] ?? 0;
    expect(verifications).toBeGreaterThanOrEqual(1);
    expect(verifications).toBeLessThanOrEqual(5);
    const bad = results.filter((r) => r.status === 401);
    const blocked = results.filter((r) => r.status === 429);
    expect(bad.length).toBe(verifications);
    expect(bad.length + blocked.length).toBe(200);
    for (const r of blocked) expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await login(u.email, PW, freshIp())).status).toBe(429); // still delayed, never hard locked
  }, 120_000);

  it('200 parallel logins from one attributed IP verify at most 20 passwords', async () => {
    const ip = freshIp();
    hashLimiter.resetStats();
    const results = await Promise.all(Array.from({ length: 200 }, () => login(newEmail('nobody'), 'wrong password here', ip)));
    const s = hashLimiter.stats().started;
    const work = (s['login-verify'] ?? 0) + (s.dummy ?? 0);
    expect(work).toBeLessThanOrEqual(20);
    expect(results.filter((r) => r.status === 401).length).toBe(work);
    expect(results.filter((r) => r.status === 429).length).toBe(200 - work);
  }, 120_000);

  it('a correct login clears the account counter', async () => {
    const u = await verified();
    const key = accountKey(u.email);
    for (let i = 0; i < 4; i++) expect((await login(u.email, 'wrong password here', freshIp())).status).toBe(401);
    expect((await throttleRow(key))!.failures).toBe(4);
    expect((await login(u.email, PW, freshIp())).status).toBe(200);
    expect((await throttleRow(key))!.failures).toBe(0);
    for (let i = 0; i < 4; i++) expect((await login(u.email, 'wrong password here', freshIp())).status).toBe(401); // not blocked: the counter really restarted
    expect((await throttleRow(key))!.blocked_until).toBeNull();
  }, 60_000);

  it('concurrent success/failure mixes stay consistent (no errors, no phantom block, counter within bounds)', async () => {
    const u = await verified();
    const key = accountKey(u.email);
    const ip = freshIp();
    const results = await Promise.all([
      ...Array.from({ length: 2 }, () => login(u.email, 'wrong password here', ip)),
      ...Array.from({ length: 2 }, () => login(u.email, PW, ip)),
    ]);
    for (const r of results) expect([200, 401]).toContain(r.status);
    expect(results.filter((r) => r.status === 200).length).toBe(2);
    const row = (await throttleRow(key))!;
    expect(row.failures).toBeGreaterThanOrEqual(0);
    expect(row.failures).toBeLessThanOrEqual(2);
    expect(row.blocked_until).toBeNull();
    expect((await login(u.email, PW, freshIp())).status).toBe(200);
    expect((await throttleRow(key))!.failures).toBe(0);
    const ipRow = await throttleRow(`ip:${ip}`);
    expect(ipRow!.failures).toBeLessThanOrEqual(2); // each success refunded its own reservation
  }, 60_000);

  it('the exponential delay survives the atomic reservation (6th attempt after the delay doubles it)', async () => {
    const u = await verified();
    const key = accountKey(u.email);
    for (let i = 0; i < 5; i++) await login(u.email, 'wrong password here', freshIp());
    const first = await throttleRow(key);
    expect(first!.failures).toBe(5);
    const d1 = first!.blocked_until!.getTime() - Date.now();
    expect(d1).toBeGreaterThan(10_000); expect(d1).toBeLessThanOrEqual(15_000);
    await pools.owner.query(`UPDATE auth_throttle SET blocked_until = now() - interval '1 second' WHERE key = $1`, [key]); // the delay elapsed
    expect((await login(u.email, 'wrong password here', freshIp())).status).toBe(401);
    const second = await throttleRow(key);
    expect(second!.failures).toBe(6);
    const d2 = second!.blocked_until!.getTime() - Date.now();
    expect(d2).toBeGreaterThan(25_000); expect(d2).toBeLessThanOrEqual(30_000);
  }, 60_000);

  it('a 503 from a saturated hash queue does not charge the login attempt', async () => {
    const u = await verified();
    const key = accountKey(u.email);
    const ip = freshIp();
    hashLimiter.configure({ maxConcurrent: 1, maxQueue: 0 });
    const blocker = hashLimiter.run('blocker', () => new Promise<void>((r) => setTimeout(r, 600)), 'high');
    await new Promise((r) => setTimeout(r, 30));
    const r = await login(u.email, PW, ip);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('2');
    await blocker;
    expect((await throttleRow(key))?.failures ?? 0).toBe(0);
    expect((await throttleRow(`ip:${ip}`))?.failures ?? 0).toBe(0);
    hashLimiter.configure({ maxConcurrent: 2, maxQueue: 20 });
    expect((await login(u.email, PW, ip)).status).toBe(200);
  }, 60_000);

  it('unverified login: only the holder of the registration password learns it is waiting for verification', async () => {
    const email = newEmail('u');
    await register(email, 'my own chosen passphrase');
    expect((await login(email, 'my own chosen passphrase')).status).toBe(403);
    expect((await login(email, 'somebody elses guess')).status).toBe(401);
    expect((await login(newEmail('u'), 'somebody elses guess')).status).toBe(401);
  });
});
