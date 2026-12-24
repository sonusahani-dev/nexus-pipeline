// Real email delivery (docs/EMAIL-DELIVERY.md): SMTP transport against an in-process SMTP stub (node:net), config validation,
// production start-up refusal, header-injection rejection, secret hygiene and failure behaviour of the auth flows.
import { createServer, type Server, type Socket, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { uuidv7 } from '@nexus/shared';
import { bootApp, createUser, pools, type Booted } from './helpers.js';
import { CONFIG } from '../src/modules/platform/index.js';
import { DevMailer, MailConfigError, MailDeliveryError, SmtpMailer, loadMailConfig, mailProviders, MAILER, type SmtpConfig } from '../src/modules/identity/index.js';
import { MailInvitationNotifier } from '../src/modules/tenancy/notifier.js';

// ------------------------------------------------------------------------------------------------ SMTP stub
interface Received { user: string | undefined; from: string; to: string[]; data: string }
interface Stub { server: Server; port: number; received: Received[]; sockets: Set<Socket>; close(): Promise<void> }
const USER = 'relay-user';
const PASS = 'S3cr3t-Relay-Passw0rd!';

async function startStub(opts: { user?: string; pass?: string } = {}): Promise<Stub> {
  const user = opts.user ?? USER; const pass = opts.pass ?? PASS;
  const received: Received[] = []; const sockets = new Set<Socket>();
  const server = createServer((sock) => {
    sockets.add(sock); sock.on('close', () => sockets.delete(sock)); sock.on('error', () => undefined);
    let buf = ''; let mode: 'cmd' | 'data' | 'auth_plain' | 'auth_user' | 'auth_pass' = 'cmd';
    let authed: string | undefined; let from = ''; let to: string[] = []; let data = ''; let loginUser = '';
    const w = (s: string) => sock.write(s + '\r\n');
    const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
    const checkAuth = (u: string, p: string) => { if (u === user && p === pass) { authed = u; w('235 2.7.0 Authentication successful'); } else w('535 5.7.8 Authentication credentials invalid'); };
    w('220 stub ESMTP');
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (mode === 'data') {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          data = buf.slice(0, end); buf = buf.slice(end + 5);
          received.push({ user: authed, from, to, data }); mode = 'cmd'; w('250 2.0.0 queued'); continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
        if (mode === 'auth_plain') { const [, u, p] = b64(line).split('\0'); mode = 'cmd'; checkAuth(u ?? '', p ?? ''); continue; }
        if (mode === 'auth_user') { loginUser = b64(line); mode = 'auth_pass'; w('334 UGFzc3dvcmQ6'); continue; }
        if (mode === 'auth_pass') { mode = 'cmd'; checkAuth(loginUser, b64(line)); continue; }
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO')) { sock.write('250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n'); }
        else if (cmd.startsWith('HELO')) w('250 localhost');
        else if (cmd.startsWith('AUTH PLAIN')) { const rest = line.slice(10).trim(); if (rest) checkAuth(...((): [string, string] => { const [, u, p] = b64(rest).split('\0'); return [u ?? '', p ?? '']; })()); else { mode = 'auth_plain'; w('334 '); } }
        else if (cmd.startsWith('AUTH LOGIN')) { mode = 'auth_user'; w('334 VXNlcm5hbWU6'); }
        else if (cmd.startsWith('MAIL FROM:')) { if (!authed) w('530 5.7.0 Authentication required'); else { from = /<([^>]*)>/.exec(line)?.[1] ?? ''; to = []; w('250 ok'); } }
        else if (cmd.startsWith('RCPT TO:')) { to.push(/<([^>]*)>/.exec(line)?.[1] ?? ''); w('250 ok'); }
        else if (cmd === 'DATA') { mode = 'data'; w('354 go'); }
        else if (cmd === 'RSET') w('250 ok');
        else if (cmd === 'NOOP') w('250 ok');
        else if (cmd === 'QUIT') { w('221 bye'); sock.end(); }
        else w('502 not implemented');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { server, port, received, sockets, close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}

/** Decodes quoted-printable (nodemailer encodes long lines and '=' that way). */
const qp = (s: string): string => s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const deadPort = async (): Promise<number> => { const s = await startStub(); const p = s.port; await s.close(); return p; };

const smtpCfg = (port: number, over: Partial<SmtpConfig> = {}): SmtpConfig => ({
  transport: 'smtp', host: '127.0.0.1', port, secure: false, user: USER, password: PASS,
  from: 'NEXUS <no-reply@mail.example.test>', fromAddress: 'no-reply@mail.example.test', insecureLoopback: true, ...over,
});

// ------------------------------------------------------------------------------------------------ config
const PROD_OK = { NODE_ENV: 'production', NEXUS_MAIL_TRANSPORT: 'smtp', NEXUS_SMTP_HOST: 'smtp.example.test', NEXUS_SMTP_USER: 'u', NEXUS_SMTP_PASSWORD: 'p', NEXUS_MAIL_FROM: 'no-reply@example.test' };

describe('mail configuration', () => {
  it('defaults to the dev transport outside production', () => {
    expect(loadMailConfig({}, 'development')).toEqual({ transport: 'dev' });
    expect(loadMailConfig({ NEXUS_MAIL_TRANSPORT: 'dev' }, 'test')).toEqual({ transport: 'dev' });
  });

  it('parses a complete smtp config with STARTTLS (port 587) by default and implicit TLS (465) when asked', () => {
    const a = loadMailConfig(PROD_OK, 'production') as SmtpConfig;
    expect(a).toMatchObject({ transport: 'smtp', host: 'smtp.example.test', port: 587, secure: false, user: 'u', password: 'p', from: 'no-reply@example.test', insecureLoopback: false });
    const b = loadMailConfig({ ...PROD_OK, NEXUS_SMTP_SECURE: 'true', NEXUS_MAIL_FROM: 'NEXUS Alerts <no-reply@example.test>' }, 'production') as SmtpConfig;
    expect(b).toMatchObject({ port: 465, secure: true, from: 'NEXUS Alerts <no-reply@example.test>', fromAddress: 'no-reply@example.test' });
    expect((loadMailConfig({ ...PROD_OK, NEXUS_SMTP_PORT: '2525' }, 'production') as SmtpConfig).port).toBe(2525);
  });

  it.each<[string, Record<string, string>]>([
    ['production without a transport', { NODE_ENV: 'production' }],
    ['production with the dev transport', { ...PROD_OK, NEXUS_MAIL_TRANSPORT: 'dev' }],
    ['unknown transport', { ...PROD_OK, NEXUS_MAIL_TRANSPORT: 'sendgrid' }],
    ['missing host', { ...PROD_OK, NEXUS_SMTP_HOST: '' }],
    ['host with a scheme', { ...PROD_OK, NEXUS_SMTP_HOST: 'smtp://smtp.example.test' }],
    ['host with a port', { ...PROD_OK, NEXUS_SMTP_HOST: 'smtp.example.test:587' }],
    ['non-numeric port', { ...PROD_OK, NEXUS_SMTP_PORT: '58x' }],
    ['port out of range', { ...PROD_OK, NEXUS_SMTP_PORT: '70000' }],
    ['port zero', { ...PROD_OK, NEXUS_SMTP_PORT: '0' }],
    ['bad boolean', { ...PROD_OK, NEXUS_SMTP_SECURE: 'yes' }],
    ['user without password', { ...PROD_OK, NEXUS_SMTP_PASSWORD: '' }],
    ['no credentials in production', { ...PROD_OK, NEXUS_SMTP_USER: '', NEXUS_SMTP_PASSWORD: '' }],
    ['credential with a newline', { ...PROD_OK, NEXUS_SMTP_PASSWORD: 'a\r\nb' }],
    ['missing from', { ...PROD_OK, NEXUS_MAIL_FROM: '' }],
    ['from without domain', { ...PROD_OK, NEXUS_MAIL_FROM: 'no-reply' }],
    ['from with CRLF injection', { ...PROD_OK, NEXUS_MAIL_FROM: 'a@example.test\r\nBcc: x@example.test' }],
    ['from with two addresses', { ...PROD_OK, NEXUS_MAIL_FROM: 'a@example.test, b@example.test' }],
    ['insecure plaintext flag in production', { ...PROD_OK, NEXUS_SMTP_DEV_INSECURE: 'true', NEXUS_SMTP_HOST: 'localhost' }],
  ])('rejects: %s', (_name, env) => {
    expect(() => loadMailConfig(env, env.NODE_ENV ?? 'production')).toThrow(MailConfigError);
  });

  it('allows plaintext only with the explicit flag, outside production, to a loopback host', () => {
    const dev = { NEXUS_MAIL_TRANSPORT: 'smtp', NEXUS_SMTP_HOST: '127.0.0.1', NEXUS_MAIL_FROM: 'a@example.test', NEXUS_SMTP_DEV_INSECURE: 'true' };
    expect((loadMailConfig(dev, 'development') as SmtpConfig).insecureLoopback).toBe(true);
    expect(() => loadMailConfig({ ...dev, NEXUS_SMTP_HOST: 'smtp.example.test' }, 'development')).toThrow(/loopback/);
    expect(() => loadMailConfig(dev, 'production')).toThrow(MailConfigError);
  });

  it('error messages never contain the credentials', () => {
    for (const env of [{ ...PROD_OK, NEXUS_SMTP_PASSWORD: 'hunter2hunter2', NEXUS_SMTP_HOST: 'bad host' }, { ...PROD_OK, NEXUS_SMTP_PASSWORD: 'hunter2hunter2', NEXUS_MAIL_FROM: 'nope' }]) {
      try { loadMailConfig(env, 'production'); throw new Error('should have thrown'); } catch (e) { expect((e as Error).message).not.toContain('hunter2hunter2'); }
    }
  });
});

describe('start-up refusal (provider factory)', () => {
  const saved = { ...process.env };
  afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  const compile = (nodeEnv: string) => Test.createTestingModule({ providers: [{ provide: CONFIG, useValue: { nodeEnv, secureCookies: nodeEnv === 'production' } }, DevMailer, ...mailProviders] }).compile();

  it('production without smtp refuses to start; production with an incomplete or plaintext config refuses too', async () => {
    Object.assign(process.env, { NODE_ENV: 'production' }); delete process.env.NEXUS_MAIL_TRANSPORT;
    await expect(compile('production')).rejects.toThrow(/NEXUS_MAIL_TRANSPORT/);
    Object.assign(process.env, { ...PROD_OK, NEXUS_SMTP_HOST: '' });
    await expect(compile('production')).rejects.toThrow(/NEXUS_SMTP_HOST/);
    Object.assign(process.env, { ...PROD_OK, NEXUS_SMTP_HOST: 'localhost', NEXUS_SMTP_DEV_INSECURE: 'true' });
    await expect(compile('production')).rejects.toThrow(/NEXUS_SMTP_DEV_INSECURE/);
  });

  it('a complete production config yields an SmtpMailer (never the DevMailer); development yields the DevMailer', async () => {
    Object.assign(process.env, PROD_OK);
    const prod = await compile('production');
    expect(prod.get(MAILER)).toBeInstanceOf(SmtpMailer);
    await prod.close();
    delete process.env.NEXUS_MAIL_TRANSPORT; delete process.env.NEXUS_SMTP_HOST;
    const dev = await compile('development');
    expect(dev.get(MAILER)).toBeInstanceOf(DevMailer);
    await dev.close();
  });
});

// ------------------------------------------------------------------------------------------------ transport
describe('SmtpMailer against the SMTP stub', () => {
  let stub: Stub; let mailer: SmtpMailer;
  beforeAll(async () => { stub = await startStub(); mailer = SmtpMailer.fromConfig(smtpCfg(stub.port), { retryDelaysMs: [50, 100] }); });
  afterAll(async () => { await mailer.onModuleDestroy(); await stub.close(); });

  it('delivers a verification mail: authenticated, right envelope, subject and link in the plain-text body', async () => {
    const link = 'https://app.example.test/verify-email?token=abc123_DEF-456';
    await mailer.deliver({ to: 'ada@example.test', kind: 'verify_email', subject: 'Verify your NEXUS email address', text: `Confirm your email address: ${link}\nThe link expires in 24 hours.`, link, token: 'abc123_DEF-456' });
    const m = stub.received.at(-1)!;
    expect(m).toMatchObject({ user: USER, from: 'no-reply@mail.example.test', to: ['ada@example.test'] });
    const body = qp(m.data);
    expect(body).toContain('From: NEXUS <no-reply@mail.example.test>');
    expect(body).toContain('To: ada@example.test');
    expect(body).toContain('Subject: Verify your NEXUS email address');
    expect(body).toContain(link);
    expect(body).toMatch(/Content-Type: text\/plain/i);
    expect(body).not.toMatch(/Content-Type: text\/html/i);
  });

  it('send() is queued: it returns before delivery and the message still arrives', async () => {
    const before = stub.received.length;
    await mailer.send({ to: 'queued@example.test', kind: 'password_reset', subject: 'Reset your NEXUS password', text: 'Reset: https://app.example.test/reset-password?token=zzz', link: 'https://app.example.test/reset-password?token=zzz', token: 'zzz' });
    await mailer.idle();
    expect(stub.received.length).toBe(before + 1);
    expect(stub.received.at(-1)!.to).toEqual(['queued@example.test']);
    expect(qp(stub.received.at(-1)!.data)).not.toContain('X-Token'); // the raw token is never a header
  });

  it('delivers an invitation through the notifier adapter with the accept link and no header injection from the org name', async () => {
    const notifier = new MailInvitationNotifier({ nodeEnv: 'production' } as never, mailer);
    const acceptUrl = 'https://app.example.test/invitations/accept?token=INV_tok-123';
    await notifier.send({ email: 'new@example.test', token: 'INV_tok-123', acceptUrl, organizationName: 'Acme\r\nBcc: attacker@example.test', role: 'admin', invitedByName: 'Grace\nHopper', expiresAt: new Date(Date.now() + 7 * 86400_000) });
    await mailer.idle();
    const m = stub.received.at(-1)!;
    expect(m.to).toEqual(['new@example.test']);
    const body = qp(m.data);
    expect(body).toContain(acceptUrl);
    expect(body).toMatch(/Subject: You are invited to join Acme Bcc: attacker@example.test on NEXUS/);
    expect(body).not.toMatch(/^Bcc:/im);
    expect(notifier.lastFor('new@example.test')).toBeUndefined(); // no token-bearing outbox in production
  });

  it.each<[string, Partial<{ to: string; subject: string }>]>([
    ['CRLF in subject', { subject: 'Hi\r\nBcc: attacker@example.test' }],
    ['LF in subject', { subject: 'Hi\nBcc: attacker@example.test' }],
    ['CR in subject', { subject: 'Hi\rX: y' }],
    ['CRLF in recipient', { to: 'a@example.test\r\nBcc: attacker@example.test' }],
    ['second recipient via comma', { to: 'a@example.test,attacker@example.test' }],
    ['display-name recipient', { to: 'Eve <attacker@example.test>' }],
    ['empty recipient', { to: '' }],
    ['recipient with space', { to: 'a b@example.test' }],
  ])('rejects header injection: %s (nothing reaches the relay)', async (_n, over) => {
    const count = stub.received.length;
    const msg = { to: 'a@example.test', kind: 'verify_email' as const, subject: 'Hello', text: 'body https://app.example.test/x', ...over };
    await expect(mailer.send(msg)).rejects.toMatchObject({ name: 'MailDeliveryError', code: 'invalid_message' });
    await expect(mailer.deliver(msg)).rejects.toBeInstanceOf(MailDeliveryError);
    await mailer.idle();
    expect(stub.received.length).toBe(count);
  });

  it('rejects a non-http link and an over-long body', async () => {
    const base = { to: 'a@example.test', kind: 'verify_email' as const, subject: 'Hello', text: 'x' };
    await expect(mailer.send({ ...base, link: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'invalid_message' });
    await expect(mailer.send({ ...base, text: 'x'.repeat(30_000) })).rejects.toMatchObject({ code: 'invalid_message' });
  });
});

describe('failures: typed, redacted, bounded', () => {
  it('wrong password -> MailDeliveryError(auth); neither the password, user nor body appears in the error', async () => {
    const stub = await startStub({ pass: 'different-password-on-relay' });
    const mailer = SmtpMailer.fromConfig(smtpCfg(stub.port));
    const err = await mailer.deliver({ to: 'a@example.test', kind: 'verify_email', subject: 'Hello', text: 'secret body https://app.example.test/x?token=TOK999' }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(MailDeliveryError);
    expect((err as MailDeliveryError).code).toBe('auth');
    expect((err as MailDeliveryError).retryable).toBe(false);
    const dump = `${(err as Error).message}\n${(err as Error).stack}\n${JSON.stringify(err)}\n${String(err)}`;
    for (const secret of [PASS, USER, 'TOK999', 'secret body', 'a@example.test']) expect(dump).not.toContain(secret);
    expect(stub.received).toHaveLength(0);
    await mailer.onModuleDestroy(); await stub.close();
  });

  it('relay down -> typed retryable connection error; queued sends retry a bounded number of times and log without secrets', async () => {
    const port = await deadPort();
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((l) => vi.spyOn(Logger.prototype, l).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
    const mailer = SmtpMailer.fromConfig(smtpCfg(port), { retryDelaysMs: [20, 20] });
    const direct = await mailer.deliver({ to: 'a@example.test', kind: 'verify_email', subject: 'Hello', text: 'x https://app.example.test/x' }).then(() => undefined, (e: unknown) => e);
    expect(direct).toMatchObject({ name: 'MailDeliveryError', code: 'connection', retryable: true });
    await mailer.send({ to: 'victim@example.test', kind: 'password_reset', subject: 'Reset your NEXUS password', text: 'Reset: https://app.example.test/reset-password?token=RESETTOK', link: 'https://app.example.test/reset-password?token=RESETTOK', token: 'RESETTOK' });
    await mailer.idle();
    spies.forEach((s) => s.mockRestore());
    const all = lines.join('\n');
    expect(all).toMatch(/attempt 1 failed/); expect(all).toMatch(/attempt 2 failed/); expect(all).toMatch(/failed kind=password_reset .*attempts=3/);
    for (const secret of [PASS, USER, 'RESETTOK', 'victim@example.test', 'Reset:']) expect(all).not.toContain(secret);
    await mailer.onModuleDestroy();
  });

  it('a hung relay is cut off at the send timeout instead of hanging', async () => {
    const hung = new Set<Socket>();
    const server = createServer((s) => { hung.add(s); s.on('error', () => undefined); /* accepts, never greets */ });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const mailer = SmtpMailer.fromConfig(smtpCfg((server.address() as AddressInfo).port), { sendTimeoutMs: 300 });
    const t0 = Date.now();
    await expect(mailer.deliver({ to: 'a@example.test', kind: 'verify_email', subject: 'Hello', text: 'x https://app.example.test/x' })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
    await mailer.onModuleDestroy();
    await new Promise<void>((r) => { server.close(() => r()); for (const s of hung) s.destroy(); });
  });

  it('queue is bounded: overflow is dropped and logged, send() never throws', async () => {
    const port = await deadPort();
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const mailer = SmtpMailer.fromConfig(smtpCfg(port), { maxPending: 2, retryDelaysMs: [] });
    const m = { to: 'a@example.test', kind: 'verify_email' as const, subject: 'Hello', text: 'x https://app.example.test/x' };
    await Promise.all([mailer.send(m), mailer.send(m), mailer.send(m), mailer.send(m)]);
    expect(spy.mock.calls.some((c) => String(c[0]).includes('queue_full'))).toBe(true);
    await mailer.idle();
    spy.mockRestore();
    await mailer.onModuleDestroy();
  });
});

// ------------------------------------------------------------------------------------------------ end to end through the HTTP API
describe('auth flows over the real SMTP transport', () => {
  const PW = 'correct horse battery staple';
  const saved = { ...process.env };
  let stub: Stub; let app: Booted;
  const post = async (path: string, body: unknown) => {
    const t0 = Date.now();
    const res = await fetch(`${app.url}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, ms: Date.now() - t0 };
  };
  const waitFor = async <T>(f: () => T | undefined, ms = 5000): Promise<T> => { const end = Date.now() + ms; for (;;) { const v = f(); if (v !== undefined) return v; if (Date.now() > end) throw new Error('timeout waiting for mail'); await new Promise((r) => setTimeout(r, 25)); } };

  beforeAll(async () => {
    stub = await startStub();
    Object.assign(process.env, { NEXUS_MAIL_TRANSPORT: 'smtp', NEXUS_SMTP_HOST: '127.0.0.1', NEXUS_SMTP_PORT: String(stub.port), NEXUS_SMTP_DEV_INSECURE: 'true', NEXUS_SMTP_USER: USER, NEXUS_SMTP_PASSWORD: PASS, NEXUS_MAIL_FROM: 'NEXUS <no-reply@mail.example.test>' });
    app = await bootApp();
  });
  afterAll(async () => {
    await pools.owner.query('DELETE FROM auth_throttle');
    await app.close(); await stub.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('register delivers a real verification mail whose link verifies the account', async () => {
    const email = `e2e-${uuidv7().slice(-12)}@example.test`;
    const reg = await post('/auth/register', { email, password: PW, name: 'Ada' });
    expect(reg.status).toBe(202);
    const m = await waitFor(() => stub.received.find((r) => r.to.includes(email)));
    expect(m.user).toBe(USER);
    const body = qp(m.data);
    const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(body)?.[1];
    expect(token).toBeTruthy();
    expect(body).toContain('Subject: Verify your NEXUS email address');
    expect((await post('/auth/verify-email', { token, password: PW })).status).toBe(200);
  });

  it('with the relay DOWN, register for a new address and for an existing one answer identically and promptly (no delivery oracle, no hang)', async () => {
    const existing = await createUser({ verified: true });
    await stub.close(); // relay unreachable from now on
    const fresh = `down-${uuidv7().slice(-12)}@example.test`;
    const a = await post('/auth/register', { email: fresh, password: PW, name: 'Ada' });
    const b = await post('/auth/register', { email: existing.email, password: PW, name: 'Ada' });
    const c = await post('/auth/forgot-password', { email: fresh });
    const d = await post('/auth/forgot-password', { email: `nobody-${uuidv7().slice(-12)}@example.test` });
    expect([a.status, b.status, c.status, d.status]).toEqual([202, 202, 202, 202]);
    expect(a.text).toBe(b.text);
    for (const r of [a, b, c, d]) expect(r.ms).toBeLessThan(3000); // far below the 10 s connect / 20 s send bounds: delivery is off the request path
  });
});
