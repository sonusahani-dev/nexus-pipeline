// Real end-to-end proof (milestones M8 + Phase 2 + Phase 2.1). Real processes, real PostgreSQL, no mocks, NO auth bypass:
//   register -> verification link read from the REAL delivered email (SMTP over STARTTLS to a local test relay) -> verify with the
//   registrant's password -> login -> create org/project/API key through the product API -> demo Node app + SDK -> ingestion API ->
//   pg-boss -> worker -> grouping -> dashboard read as the logged-in user (API and Next.js SSR), plus the Phase 2/2.1 safety checks.
// The web-facing API runs in PRODUCTION mode (required because `next start` forces the __Host- cookie name): it only boots with random
// NEXUS_PROXY_SECRET / NEXUS_SESSION_SECRET, an https NEXUS_WEB_ORIGIN and a complete TLS SMTP configuration. The relay is tools/e2e/smtp-stub.mjs
// with a throwaway self-signed certificate generated at run time by `openssl` (never checked in); the API trusts it through
// NODE_EXTRA_CA_CERTS, certificate verification stays ON. Secrets are random per run.
// Prerequisites: `pnpm db:up`, `pnpm db:migrate`, `pnpm queue:install`, `pnpm build` and `openssl` on PATH.
// Usage: NEXUS_E2E_EXPECT_DB=<database name> node tools/e2e/run.mjs
// DATABASE ISOLATION (fail closed): explicitly set process environment variables take precedence over the repository .env (the .env is only a fallback),
// the resolved DATABASE_URL_* set is computed ONCE and handed to every spawned API and worker process, NEXUS_E2E_EXPECT_DB (required) names the database
// the run must use, and tools/e2e/db-identity-guard.cjs is preloaded INSIDE every spawned API and worker process to verify it (see that file).
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { startSmtpStub } from './smtp-stub.mjs';
import { runPhase3 } from './phase3.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const API = 'http://127.0.0.1:3001'; // production-mode API (SMTP mailer) behind the production-built web
const API2 = 'http://127.0.0.1:3002'; // dev-mode boot with deliberately tiny ingest limits (rate-limit and quota checks only)
const API3 = 'http://127.0.0.1:3003'; // dev-mode boot with a tiny failed-authentication budget per IP (per-IP ingestion gate)
const WEB = 'http://127.0.0.1:3000';
const WEB_ORIGIN = 'https://nexus.example.test'; // what the API and the web server treat as the dashboard origin (CSRF/Origin rule, email links)
const PASSWORD = 'correct-horse-battery-staple-9';
const run = randomUUID().slice(0, 8);
const tmpDir = join(dirname(fileURLToPath(import.meta.url)), '.tmp', run);
const secrets = {
  proxy: randomBytes(32).toString('hex'),
  session: randomBytes(32).toString('hex'),
  smtpUser: `u${randomBytes(6).toString('hex')}`,
  smtpPassword: randomBytes(18).toString('hex'),
  // Phase 3 (3.13): production requires a keyring; API and worker MUST share it (the worker decrypts what the API sealed). Random per run.
  encryptionKeys: `e2e${randomBytes(2).toString('hex')}:${randomBytes(32).toString('base64')}`,
};
const expectedDb = process.env.NEXUS_E2E_EXPECT_DB ?? '';
const children = [];
const checks = [];
let smtp;
const check = (name, ok, detail = '') => { checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } if (Date.now() > end) throw new Error(`timeout: ${label}`); await sleep(250); }
}
const GUARD = join(root, 'tools', 'e2e', 'db-identity-guard.cjs').replaceAll('\\', '/');
const guardEnv = (label) => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${GUARD}"`.trim(),
  NEXUS_E2E_EXPECT_DB: expectedDb, NEXUS_E2E_LABEL: label, NEXUS_E2E_IDENTITY_DIR: tmpDir,
  NEXUS_E2E_PG_FROM: join(root, 'packages', 'database', 'package.json'),
});
function start(name, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...opts.env, ...(name === 'web' ? {} : guardEnv(name)) }, stdio: ['ignore', 'pipe', 'pipe'], ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  p.output = '';
  p.stdout.on('data', (d) => { p.output += d; });
  p.stderr.on('data', (d) => { p.output += d; });
  children.push({ name, p });
  return p;
}
const stopAll = () => { for (const { p } of children) { try { p.kill(); } catch { /* already gone */ } } };
const free = async (url) => { try { await fetch(url); return false; } catch { return true; } };
const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');

const runDemo = (key, label) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['tools/e2e/demo-app.mjs', key, API, label], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('exit', (code) => resolve({ code, out }));
});

// --- product API client (what a dashboard/browser does: session cookie + X-Nexus-CSRF + Origin) ---
async function http(base, who, method, path, body, extraHeaders = {}) {
  const headers = { accept: 'application/json', ...(!who && path.startsWith('/auth/') && !extraHeaders['x-nexus-proxy-auth'] ? vouch(freshIp()) : {}), ...extraHeaders };
  if (who?.cookie) headers.cookie = who.cookie;
  if (who?.csrf && method !== 'GET') headers['x-nexus-csrf'] = who.csrf;
  if (who) headers.origin = WEB_ORIGIN;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, headers: res.headers };
}
const api = (who, method, path, body, extraHeaders) => http(API, who, method, path, body, extraHeaders);
const must = (r, status, what) => { if (r.status !== status) throw new Error(`${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.json)}`); return r.json; };
/** Headers the web server sends so the API believes the client address (D1). Only possible with the per-run NEXUS_PROXY_SECRET. */
const vouch = (ip) => ({ 'x-nexus-proxy-auth': secrets.proxy, 'x-nexus-client-ip': ip });
/** A random documentation-range address per call: runs do not share per-IP throttle state in the database, and calls made on behalf of different 'browsers' do not throttle each other. */
const freshIp = () => `198.18.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const sessionCookieOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-nexus_session='));

/** Waits for a message delivered to the SMTP relay for `email` (index >= from) whose text matches `re`; returns { link, token, msg }. */
async function waitMail(email, re, from = 0, label = 'mail') {
  const msg = await waitFor(() => smtp.messages.slice(from).reverse().find((m) => m.to.includes(email) && re.test(m.text)), `${label} for ${email}`, 30_000);
  const link = msg.text.match(/https?:\/\/\S+/)?.[0];
  return { msg, link, token: link ? new URL(link).searchParams.get('token') : null };
}
const VERIFY_RE = /verify-email\?token=/;
const INVITE_RE = /invited you to join/;

async function loginRaw(email, password, headers) {
  const r = await api(null, 'POST', '/auth/login', { email, password }, headers);
  return r;
}
async function signUp(label) {
  const email = `${label}-${run}@example.test`;
  const from = smtp.messages.length;
  must(await api(null, 'POST', '/auth/register', { email, password: PASSWORD, name: `E2E ${label}` }), 202, `register ${label}`);
  const { token } = await waitMail(email, VERIFY_RE, from, 'verification mail');
  must(await api(null, 'POST', '/auth/verify-email', { token, password: PASSWORD }), 200, `verify ${label}`);
  const r = await loginRaw(email, PASSWORD);
  const j = must(r, 200, `login ${label}`);
  return { email, cookie: sessionCookieOf(r), csrf: j.csrfToken, userId: j.user.id };
}
async function provision(who, label) {
  const org = must(await api(who, 'POST', '/orgs', { name: `${label} ${run}` }), 201, `create org ${label}`);
  const project = must(await api(who, 'POST', `/orgs/${org.id}/projects`, { name: `${label} project` }), 201, `create project ${label}`);
  const key = must(await api(who, 'POST', `/orgs/${org.id}/projects/${project.id}/api-keys`, { name: `${label} key`, environment: 'production' }), 201, `create key ${label}`);
  return { orgId: org.id, projectId: project.id, keyId: key.id, apiKey: key.key };
}
const ingest = (base, key, events = []) => fetch(`${base}/api/v1/ingest/events`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), 'idempotency-key': `${randomUUID()}-e2e` },
  body: JSON.stringify({ schema_version: 1, events }),
});
const oneEvent = () => ({
  schema_version: 1, event_id: randomUUID(), event_type: 'exception', occurred_at: new Date().toISOString(),
  service: { name: 'e2e-limits', version: '1' }, release: 'v1', severity: 'error',
  payload: { type: 'LimitProbeError', message: 'limit probe', handled: true, stacktrace: { frames: [{ function: 'probe', filename: 'probe.js', lineno: 1, colno: 1, in_app: true }] } },
  attributes: {}, sdk: { name: 'e2e', version: '0' },
});

const decodeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Hidden inputs of the first <form> in an SSR page (React server-action fields such as $ACTION_ID_/$ACTION_REF_ must be sent back). */
function hiddenInputs(html) {
  const out = [];
  const form = html.match(/<form\b[\s\S]*?<\/form>/)?.[0] ?? '';
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    if (!/type="hidden"/.test(tag)) continue;
    const name = tag.match(/name="([^"]*)"/)?.[1];
    const value = tag.match(/value="([^"]*)"/)?.[1] ?? '';
    if (name !== undefined) out.push([decodeHtml(name), decodeHtml(value)]);
  }
  return out;
}
/** Submits the real login form of the production-built web server the way a browser does without JavaScript (multipart POST of the form fields). */
async function webLogin(email, password, nextValue) {
  const page = await (await fetch(`${WEB}/login?next=%2F%09%2Fevil.com`)).text();
  const fd = new FormData();
  for (const [k, v] of hiddenInputs(page)) fd.append(k, k === 'next' && nextValue !== undefined ? nextValue : v);
  fd.append('email', email);
  fd.append('password', password);
  return fetch(`${WEB}/login`, { method: 'POST', body: fd, redirect: 'manual', headers: { origin: WEB_ORIGIN, 'x-forwarded-host': new URL(WEB_ORIGIN).host } });
}

try {
  if (!(await free(`${API}/api/v1/health/live`)) || !(await free(WEB)) || !(await free(`${API2}/api/v1/health/live`)) || !(await free(`${API3}/api/v1/health/live`))) throw new Error('ports 3000-3003 are in use; stop other dev servers first');

  // a stale NEXUS_DEV_NO_AUTH in a developer's .env would (correctly) stop a production-mode boot; processes get the database settings
  // explicitly and run from a directory without a .env.
  // Resolved ONCE: .env is a fallback only; any variable explicitly set in the process environment wins, and DATABASE_URL_* set in the process environment are used even when .env lacks them.
  const fileEnv = existsSync(join(root, '.env')) ? parseEnv(readFileSync(join(root, '.env'), 'utf8')) : {};
  const dotenv = { ...fileEnv };
  for (const k of Object.keys(fileEnv)) if (process.env[k] !== undefined) dotenv[k] = process.env[k];
  for (const k of Object.keys(process.env)) if (k.startsWith('DATABASE_URL_')) dotenv[k] = process.env[k];
  delete dotenv.NEXUS_DEV_NO_AUTH;
  // Database identity (fail closed, before anything is started): the expected database must be named explicitly and every resolved URL must point at it.
  if (!expectedDb) throw new Error('NEXUS_E2E_EXPECT_DB is required: name the database this run must use (the run refuses to guess)');
  const dbNameOf = (u) => { try { return decodeURIComponent(new URL(u).pathname.slice(1)); } catch { return null; } };
  for (const r of ['OWNER', 'APP', 'WORKER', 'MAINT']) {
    const u = dotenv[`DATABASE_URL_${r}`];
    if (!u || dbNameOf(u) !== expectedDb) throw new Error(`DATABASE_URL_${r} resolves to database "${u ? dbNameOf(u) : '(unset)'}" but NEXUS_E2E_EXPECT_DB is "${expectedDb}"; refusing to run`);
  }
  check(`database configuration resolved once: all four DATABASE_URL_* name "${expectedDb}" (process environment over .env)`, true);

  // 0. throwaway TLS certificate for the SMTP relay (openssl, generated now, deleted at the end) and the relay itself
  mkdirSync(tmpDir, { recursive: true });
  const keyFile = join(tmpDir, 'smtp-key.pem');
  const certFile = join(tmpDir, 'smtp-cert.pem');
  const ossl = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=e2e-smtp-relay', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { encoding: 'utf8', timeout: 30_000 });
  if (ossl.status !== 0) throw new Error(`openssl could not generate the throwaway SMTP certificate: ${ossl.stderr || ossl.error}`);
  smtp = await startSmtpStub({ key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8'), user: secrets.smtpUser, password: secrets.smtpPassword });
  const mailEnv = {
    NEXUS_MAIL_TRANSPORT: 'smtp', NEXUS_SMTP_HOST: '127.0.0.1', NEXUS_SMTP_PORT: String(smtp.port),
    NEXUS_SMTP_USER: secrets.smtpUser, NEXUS_SMTP_PASSWORD: secrets.smtpPassword, NEXUS_MAIL_FROM: 'NEXUS <noreply@nexus.example.test>',
  };
  const prodEnv = {
    ...dotenv, API_PORT: '3001', NODE_ENV: 'production', NEXUS_WEB_ORIGIN: WEB_ORIGIN,
    NEXUS_SESSION_SECRET: secrets.session, NEXUS_PROXY_SECRET: secrets.proxy, ...mailEnv, NODE_EXTRA_CA_CERTS: certFile,
    NEXUS_ENCRYPTION_KEYS: secrets.encryptionKeys,
  };

  // 1. start refusals (non-zero exit, clear message): bypass variable, missing proxy secret, missing/insecure mail configuration
  const boot = (env) => spawnSync(process.execPath, [join(root, 'apps/api/dist/main.js')], { cwd: tmpdir(), encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env, ...guardEnv('boot-refusal'), API_PORT: '3009' } });
  const out = (r) => `${r.stderr}${r.stdout}`;
  const r1 = boot({ ...prodEnv, NEXUS_DEV_NO_AUTH: 'true' });
  check('API refuses to start with NODE_ENV=production and NEXUS_DEV_NO_AUTH set (non-zero exit, clear message)',
    r1.status !== null && r1.status !== 0 && /NEXUS_DEV_NO_AUTH is not supported/.test(out(r1)), `exit=${r1.status}`);
  const { NEXUS_PROXY_SECRET: _omitP, ...noProxy } = prodEnv;
  const r2 = boot(noProxy);
  check('production API refuses to start without NEXUS_PROXY_SECRET (non-zero exit, clear message)', r2.status !== null && r2.status !== 0 && /NEXUS_PROXY_SECRET/.test(out(r2)), `exit=${r2.status}`);
  const { NEXUS_MAIL_TRANSPORT: _omitM, ...noMail } = prodEnv;
  const r3 = boot(noMail);
  check('production API refuses to start without the SMTP mail transport (non-zero exit, clear message)', r3.status !== null && r3.status !== 0 && /NEXUS_MAIL_TRANSPORT/.test(out(r3)), `exit=${r3.status}`);

  // 2. the real stack: production-mode API (SMTP), dev-mode worker, production-built web (same proxy secret)
  const devEnv = { ...dotenv, NODE_ENV: 'development', NEXUS_WEB_ORIGIN: 'http://localhost:3000' };
  const apiProc = start('api', process.execPath, [join(root, 'apps/api/dist/main.js')], { cwd: tmpdir(), env: prodEnv });
  // the worker shares the keyring and the real SMTP relay with the API (incident notification emails are delivered by the worker)
  start('worker', process.execPath, ['apps/api/dist/worker.js'], { env: { ...devEnv, ...mailEnv, NODE_EXTRA_CA_CERTS: certFile, NEXUS_ENCRYPTION_KEYS: secrets.encryptionKeys, API_PORT: '3001' } });
  start('web', process.execPath, [join(root, 'apps/web/node_modules/next/dist/bin/next'), 'start', '-p', '3000'], { cwd: join(root, 'apps/web'), env: { NEXUS_API_URL: API, NEXUS_WEB_ORIGIN: WEB_ORIGIN, NEXUS_PROXY_SECRET: secrets.proxy, NODE_ENV: 'production' } });

  // runtime identity: the guard INSIDE each spawned process reports the current_database() it resolved through all four roles; any other name aborts the run
  const readIdentity = (label) => { try { return JSON.parse(readFileSync(join(tmpDir, `identity-${label}.json`), 'utf8')); } catch { return null; } };
  const verifyIdentity = async (label) => {
    const rep = await waitFor(async () => readIdentity(label), `identity report of ${label}`, 30_000);
    const names = rep.current_database ? Object.values(rep.current_database) : [];
    const ok = rep.ok === true && names.length === 4 && names.every((n) => n === expectedDb);
    check(`spawned process "${label}" (pid ${rep.pid}) verified current_database() = ${expectedDb} through owner, app, worker and maint`, ok, rep.error ?? '');
    if (!ok) throw new Error(`database identity mismatch in process ${label}: ${JSON.stringify(rep)}`);
  };
  await verifyIdentity('api');
  await verifyIdentity('worker');
  {
    const requirePg = createRequire(join(root, 'packages/database/package.json'));
    const pgc = new (requirePg('pg').Client)({ connectionString: dotenv.DATABASE_URL_OWNER });
    await pgc.connect();
    try {
      const cur = (await pgc.query('SELECT current_database() AS d')).rows[0].d;
      check(`runner connection: current_database() = ${expectedDb}`, cur === expectedDb, cur);
      if (cur !== expectedDb) throw new Error(`runner resolves to database ${cur}`);
    } finally { await pgc.end(); }
  }
  await waitFor(async () => (await fetch(`${API}/api/v1/health/ready`)).status === 200, 'API ready');
  await waitFor(async () => (await fetch(`${WEB}/`)).status === 200, 'web ready');
  check('production-mode API (SMTP + secrets), worker and web processes started (no auth bypass configured)', true);

  // 3. registration + email verification through the REAL delivered email; verify-email needs the registrant's password
  const aliceEmail = `alice-${run}@example.test`;
  let mailFrom = smtp.messages.length;
  must(await api(null, 'POST', '/auth/register', { email: aliceEmail, password: PASSWORD, name: 'E2E alice' }), 202, 'register alice');
  const aliceMail = await waitMail(aliceEmail, VERIFY_RE, mailFrom, 'verification mail');
  check('registration email delivered over SMTP (STARTTLS + AUTH) to the relay with a verification link',
    aliceMail.msg.tls && aliceMail.msg.to.length === 1 && aliceMail.msg.from === 'noreply@nexus.example.test' && /^https:\/\/nexus\.example\.test\/verify-email\?token=\S+$/.test(aliceMail.link ?? ''), `to=${aliceMail.msg.to} tls=${aliceMail.msg.tls}`);
  const verifyPage = await fetch(`${WEB}/verify-email?${new URL(aliceMail.link).searchParams}`);
  const verifyHtml = await verifyPage.text();
  check('verify-email page GET renders the confirm form with a password field and does not consume the token (verify still works after)', verifyPage.status === 200 && /name="password"/.test(verifyHtml), `status=${verifyPage.status}`);
  const wrongPw = await api(null, 'POST', '/auth/verify-email', { token: aliceMail.token, password: `${PASSWORD}-wrong` });
  check('verify-email with the WRONG password is rejected with 400', wrongPw.status === 400, `status=${wrongPw.status}`);
  const rightPw = await api(null, 'POST', '/auth/verify-email', { token: aliceMail.token, password: PASSWORD });
  check('verify-email with the registrant\'s password succeeds (200) after the page GET and a wrong attempt', rightPw.status === 200, `status=${rightPw.status}`);
  const aliceLogin = await loginRaw(aliceEmail, PASSWORD);
  const alice = { email: aliceEmail, cookie: sessionCookieOf(aliceLogin), csrf: aliceLogin.json?.csrfToken, userId: aliceLogin.json?.user?.id };
  must(aliceLogin, 200, 'login alice');

  // 4. D2 end to end: pre-registration hijack. The attacker registers the victim's address with password A; the victim registers with B and verifies.
  const victimEmail = `victim-${run}@example.test`;
  const PASSWORD_A = 'attacker-chosen-password-A-1';
  const PASSWORD_B = 'victim-chosen-password-B-2';
  mailFrom = smtp.messages.length;
  must(await api(null, 'POST', '/auth/register', { email: victimEmail, password: PASSWORD_A, name: 'Attacker' }), 202, 'attacker registers victim address');
  const attackerMail = await waitMail(victimEmail, VERIFY_RE, mailFrom, 'attacker-triggered verification mail');
  mailFrom = smtp.messages.length;
  must(await api(null, 'POST', '/auth/register', { email: victimEmail, password: PASSWORD_B, name: 'Victim' }), 202, 'victim registers');
  const victimMail = await waitMail(victimEmail, VERIFY_RE, mailFrom, 'victim verification mail');
  const staleVerify = await api(null, 'POST', '/auth/verify-email', { token: attackerMail.token, password: PASSWORD_A });
  const victimVerify = await api(null, 'POST', '/auth/verify-email', { token: victimMail.token, password: PASSWORD_B });
  const attackerLogin = await loginRaw(victimEmail, PASSWORD_A);
  const victimLogin = await loginRaw(victimEmail, PASSWORD_B);
  check('D2: attacker cannot log in with password A after the victim verified with B; victim can log in with B',
    victimVerify.status === 200 && attackerLogin.status !== 200 && victimLogin.status === 200 && !sessionCookieOf(attackerLogin), `stale-token=${staleVerify.status} victim-verify=${victimVerify.status} attacker-login=${attackerLogin.status} victim-login=${victimLogin.status}`);

  // 5. users, orgs, projects and API keys through the product API
  const bob = await signUp('bob');
  const A = await provision(alice, 'acme');
  const B = await provision(bob, 'globex');
  check('users registered, verified via the emailed link (with password), logged in; orgs, projects and API keys created through the product API', Boolean(A.apiKey && B.apiKey), 'acme + globex');
  // The Next middleware (built for production) and the server code both look for the __Host- cookie, which the production API issued.
  const pageFor = (who, path) => fetch(`${WEB}${path}`, { redirect: 'manual', headers: { cookie: who.cookie } });

  // 6. a real Node.js application raises errors against organization A (and different ones against B)
  const a = await runDemo(A.apiKey, 'acme');
  check('demo app crashed with exit code 1 (SDK preserved Node crash semantics)', a.code === 1, `exit=${a.code}`);
  const b = await runDemo(B.apiKey, 'globex');
  check('second tenant\'s demo app also exited 1', b.code === 1, `exit=${b.code}`);

  // 7. durable processing + grouping + dashboard read as the logged-in user (Next.js SSR, session cookie forwarded to the API)
  const page = (who, orgId) => pageFor(who, `/orgs/${orgId}/errors`).then((r) => r.text());
  const html = await waitFor(async () => { const h = await page(alice, A.orgId); return h.includes('GatewayTimeoutError') && h.includes('TypeError') ? h : null; }, 'org A dashboard shows both errors');
  check('org A dashboard (SSR HTML, logged-in user) contains the handled GatewayTimeoutError', html.includes('GatewayTimeoutError'));
  check('org A dashboard contains the uncaught TypeError', html.includes('TypeError'));
  check('org A dashboard shows the service name', html.includes('demo-checkout'));
  check('three identical failures were grouped into ONE group with 3 events', /GatewayTimeoutError[\s\S]*?<td class="num">3<\/td>/.test(html), 'count cell = 3');
  check('org A dashboard contains org A\'s own message', html.includes('(acme)'));
  check('org A dashboard does NOT contain org B data', !html.includes('globex'));

  const htmlB = await waitFor(async () => { const h = await page(bob, B.orgId); return h.includes('GatewayTimeoutError') ? h : null; }, 'org B dashboard');
  check('org B dashboard shows only org B\'s errors', htmlB.includes('(globex)') && !htmlB.includes('(acme)'));

  // 8. drill-down (SSR) and the dashboard API read as the logged-in user
  const list = must(await api(alice, 'GET', `/orgs/${A.orgId}/errors`), 200, 'list A');
  const groupId = list.items.find((i) => i.type === 'GatewayTimeoutError').id;
  const detailHtml = await (await pageFor(alice, `/orgs/${A.orgId}/errors/${groupId}`)).text();
  check('detail page renders the stack trace with the in-app frame from the demo app', detailHtml.includes('demo-app.mjs') && detailHtml.includes('chargeCard'));
  const crossRes = await pageFor(bob, `/orgs/${B.orgId}/errors/${groupId}`);
  const cross = await crossRes.text();
  check('org A\'s group id requested under org B is a 404 page (no leak)', crossRes.status === 404 && !cross.includes('GatewayTimeoutError') && !cross.includes('(acme)'), `status=${crossRes.status}`);

  // 9. total event counts per org (3 handled + 1 uncaught each): nothing lost, nothing duplicated
  const total = (l) => l.items.reduce((n, i) => n + i.occurrenceCount, 0);
  const listB = must(await api(bob, 'GET', `/orgs/${B.orgId}/errors`), 200, 'list B');
  check('org A recorded exactly 4 events in 2 groups', total(list) === 4 && list.items.length === 2, `events=${total(list)} groups=${list.items.length}`);
  check('org B recorded exactly 4 events in 2 groups', total(listB) === 4 && listB.items.length === 2, `events=${total(listB)} groups=${listB.items.length}`);

  // --- Phase 2 checks ---
  // 10. authentication and tenant isolation on the product API
  check('unauthenticated read of the errors API is 401', (await api(null, 'GET', `/orgs/${A.orgId}/errors`)).status === 401);
  const unauthWeb = await fetch(`${WEB}/orgs/${A.orgId}/errors`, { redirect: 'manual' });
  check('unauthenticated dashboard request is redirected to login (no data)', unauthWeb.status >= 300 && unauthWeb.status < 400 && (unauthWeb.headers.get('location') ?? '').includes('/login'), `status=${unauthWeb.status}`);
  const xList = await api(bob, 'GET', `/orgs/${A.orgId}/errors`);
  const xDetail = await api(bob, 'GET', `/orgs/${A.orgId}/errors/${groupId}`);
  check('a user of another org cannot read org A\'s errors (404, list and detail)', xList.status === 404 && xDetail.status === 404, `list=${xList.status} detail=${xDetail.status}`);

  // 11. invited viewer: the invitation email is delivered over SMTP; the viewer can read, cannot create API keys
  const carol = await signUp('carol');
  mailFrom = smtp.messages.length;
  must(await api(alice, 'POST', `/orgs/${A.orgId}/invitations`, { email: carol.email, role: 'viewer' }), 201, 'invite viewer');
  const invite = await waitMail(carol.email, INVITE_RE, mailFrom, 'invitation mail');
  check('invitation email delivered over SMTP (STARTTLS) with an accept link', invite.msg.tls && /^https:\/\/nexus\.example\.test\/invitations\/accept\?token=\S+$/.test(invite.link ?? ''), `tls=${invite.msg.tls}`);
  must(await api(carol, 'POST', '/invitations/accept', { token: invite.token }), 200, 'accept invitation');
  const vRead = await api(carol, 'GET', `/orgs/${A.orgId}/errors`);
  const vCreate = await api(carol, 'POST', `/orgs/${A.orgId}/projects/${A.projectId}/api-keys`, { name: 'nope', environment: 'production' });
  const vProject = await api(carol, 'POST', `/orgs/${A.orgId}/projects`, { name: 'nope' });
  check('invited viewer can read errors (200) but cannot create API keys (403) or projects (403)', vRead.status === 200 && vCreate.status === 403 && vProject.status === 403, `read=${vRead.status} key=${vCreate.status} project=${vProject.status}`);

  // 12. revocation: a revoked key stops ingesting within seconds (same process)
  const k2 = must(await api(alice, 'POST', `/orgs/${A.orgId}/projects/${A.projectId}/api-keys`, { name: 'to-revoke', environment: 'production' }), 201, 'create key to revoke');
  const before = (await ingest(API, k2.key)).status;
  must(await api(alice, 'POST', `/orgs/${A.orgId}/projects/${A.projectId}/api-keys/${k2.id}/revoke`), 200, 'revoke key');
  const t0 = Date.now();
  const after = await waitFor(async () => { const s = (await ingest(API, k2.key)).status; return s === 401 ? s : null; }, 'revoked key rejected', 10_000).catch(() => null);
  check('revoked key: accepted before revoke, 401 after revoke within seconds', before === 202 && after === 401, `before=${before} after=${after} in ${Date.now() - t0}ms`);

  // --- Phase 2.1 checks ---
  // 13. D1 end to end: failed logins from one vouched client address do not block another address (API called the way the web server does)
  const ipA = freshIp();
  const ipB = freshIp();
  let last = 0;
  for (let i = 0; i < 25; i++) last = (await loginRaw(`nobody-${i}-${run}@example.test`, 'wrong-password-123', vouch(ipA))).status;
  const fromA = await loginRaw(bob.email, PASSWORD, vouch(ipA));
  const fromB = await loginRaw(bob.email, PASSWORD, vouch(ipB));
  const spoofed = await loginRaw(bob.email, PASSWORD, { 'x-nexus-proxy-auth': 'not-the-secret', 'x-nexus-client-ip': ipB });
  check('D1: 25 failed logins from vouched IP A throttle IP A (429) but not vouched IP B (login 200)', last === 429 && fromA.status === 429 && fromB.status === 200, `last-failure=${last} A=${fromA.status} B=${fromB.status}`);
  check('D1: a wrong X-Nexus-Proxy-Auth is ignored (the claimed client IP is not believed)', spoofed.status === 200, `status=${spoofed.status}`);

  // 14. D5 end to end: the production-built web server never redirects a login to a hostile `next`
  const frank = await signUp('frank');
  const loginPage = await (await fetch(`${WEB}/login?next=%2F%09%2Fevil.com`)).text();
  const locOk = (res) => {
    const loc = res.headers.get('location') ?? '';
    let u; try { u = new URL(loc, WEB); } catch { return false; }
    return res.status >= 300 && res.status < 400 && ['127.0.0.1', new URL(WEB_ORIGIN).hostname].includes(u.hostname) && u.pathname === '/' && !/evil\.com/i.test(loc);
  };
  const viaPage = await webLogin(frank.email, PASSWORD);
  const viaPost = await webLogin(frank.email, PASSWORD, '/\t/evil.com');
  const sess = (r) => r.headers.getSetCookie().some((c) => c.startsWith('__Host-nexus_session='));
  check('D5: /login?next=%2F%09%2Fevil.com renders next='/' in the form (hostile value dropped) and a successful login redirects to a same-origin path, not evil.com',
    hiddenInputs(loginPage).find(([k]) => k === 'next')?.[1] === '/' && sess(viaPage) && locOk(viaPage), `status=${viaPage.status} location=${viaPage.headers.get('location')} session-cookie=${sess(viaPage)}`);
  check('D5: a login POST with next=/<TAB>/evil.com redirects to /, not evil.com',
    sess(viaPost) && locOk(viaPost), `status=${viaPost.status} location=${viaPost.headers.get('location')} session-cookie=${sess(viaPost)}`);

  // 15. rate limiting and quota on a second, dev-mode boot with tiny ingest limits, on a fresh organization
  const dave = await signUp('dave');
  const C = await provision(dave, 'limits');
  const kRate = must(await api(dave, 'POST', `/orgs/${C.orgId}/projects/${C.projectId}/api-keys`, { name: 'rate', environment: 'production' }), 201, 'rate key');
  const env2 = { ...devEnv, API_PORT: '3002', NEXUS_INGEST_REQUESTS_PER_SECOND: '1', NEXUS_INGEST_REQUEST_BURST: '3', NEXUS_INGEST_DEFAULT_MONTHLY_EVENTS: '1' };
  start('api-limits', process.execPath, [join(root, 'apps/api/dist/main.js')], { cwd: tmpdir(), env: env2 });
  await verifyIdentity('api-limits');
  await waitFor(async () => (await fetch(`${API2}/api/v1/health/ready`)).status === 200, 'limits API ready');
  const burst = await Promise.all(Array.from({ length: 12 }, () => ingest(API2, kRate.key)));
  const limited = burst.filter((r) => r.status === 429);
  const ra = limited[0]?.headers.get('retry-after');
  const body429 = limited[0] ? await limited[0].json() : null;
  check('burst over the request gate gets 429 rate_limited with an integer Retry-After', limited.length > 0 && /^\d+$/.test(ra ?? '') && body429?.code === 'rate_limited' && burst.some((r) => r.status === 202), `202=${burst.filter((r) => r.status === 202).length} 429=${limited.length} retry-after=${ra}`);
  await sleep(4_000); // let the 1 req/s gate refill
  const first = await ingest(API2, C.apiKey, [oneEvent()]);
  const second = await ingest(API2, C.apiKey, [oneEvent()]);
  const q = second.status === 429 ? await second.json() : null;
  check('monthly quota exhausted: first event 202, next 429 quota_exceeded with Retry-After to next month', first.status === 202 && second.status === 429 && q?.code === 'quota_exceeded' && Number(second.headers.get('retry-after')) > 3600, `first=${first.status} second=${second.status} code=${q?.code} retry-after=${second.headers.get('retry-after')}`);

  // 16. per-IP ingestion gate: a failed-authentication budget per client address (third boot, budget of 5 failures per window)
  start('api-ipgate', process.execPath, [join(root, 'apps/api/dist/main.js')], { cwd: tmpdir(), env: { ...devEnv, API_PORT: '3003', NEXUS_INGEST_IP_AUTH_FAILURES: '5' } });
  await verifyIdentity('api-ipgate');
  await waitFor(async () => (await fetch(`${API3}/api/v1/health/ready`)).status === 200, 'ip-gate API ready');
  const badKey = () => `nxk_${randomBytes(24).toString('hex')}`;
  const statuses = [];
  let gate;
  for (let i = 0; i < 12; i++) { const r = await ingest(API3, badKey(), [oneEvent()]); statuses.push(r.status); if (r.status === 429 && !gate) gate = { retryAfter: r.headers.get('retry-after'), body: await r.json() }; }
  check('per-IP ingestion gate: after the failed-authentication budget, bad keys get 429 ip_rate_limited with Retry-After (earlier ones 401)',
    statuses.slice(0, 5).every((s) => s === 401) && gate?.body?.code === 'ip_rate_limited' && /^\d+$/.test(gate?.retryAfter ?? ''), `statuses=${statuses.join(',')} code=${gate?.body?.code} retry-after=${gate?.retryAfter}`);

  // --- Phase 3 (task 3.18): rules, incidents, deployments, logs, metrics, notifications, tenant isolation, org delete (tools/e2e/phase3.mjs) ---
  await runPhase3({ api, must, check, waitFor, signUp, provision, ingest, API, smtp, waitMail, INVITE_RE, run, root, dotenv, other: { oneEvent, B, bob } });

  // 17. the mail path itself: everything arrived over TLS with authentication, nothing was attempted in plaintext
  check('SMTP relay saw only STARTTLS+AUTH deliveries (no plaintext command attempts, no failed logins, all messages over TLS)',
    smtp.stats.plaintextRefusals === 0 && smtp.stats.authFailures === 0 && smtp.messages.length > 0 && smtp.messages.every((m) => m.tls), `messages=${smtp.messages.length}`);
  check('production API log contains no verification/invitation link or token', !/verify-email\?token=|invitations\/accept\?token=/.test(strip(apiProc.output)));
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
  for (const { name, p } of children) console.log(`--- ${name} output (tail) ---\n${strip(p.output).split('\n').slice(-15).join('\n')}`);
} finally {
  stopAll();
  try { await smtp?.close(); } catch { /* already closed */ }
  try { rmSync(join(dirname(fileURLToPath(import.meta.url)), '.tmp'), { recursive: true, force: true }); } catch { /* best effort */ }
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
