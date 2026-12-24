// Task 3.13: the deliver-notification state machine (queued -> sending -> delivered | retrying -> ... | failed), against real PostgreSQL and a real pg-boss sender as nexus_worker,
// with local receivers. Includes PRD scenario 9 (failed delivery retried and recorded), idempotent concurrent handlers, 4xx/5xx/429 policy, rate limit, auto-disable, email through
// the DevMailer, crash recovery and the poison cases.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { DevMailer } from '../src/modules/identity/mailer.js';
import { RecoverDeliveriesTask } from '../src/modules/notifications/maintenance.js';
import { verifySignature } from '../src/modules/notifications/signer.js';
import { JobHandlerRegistry, loadKeyring, type AppConfig } from '../src/modules/platform/index.js';
import { addMember, createUser, dbs, pools } from './helpers.js';
import { FAST_TUNING, addFiring, addRule, channelOf, deliverJobs, deliveriesOf, deliveryOf, handlers, linkRule, localReceiver, makeDue, rig, seedChannel, sleep, startSender, testOptions } from './notifications-util.js';
import { auditActionsOf } from './incidents-support.js';

let sender: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { sender = await startSender(); });
afterAll(async () => { await sender.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });
const ctx = () => ({ db: dbs.worker, sender: sender.sender });
const job = (orgId: string, deliveryId: string) => ({ organizationId: orgId, deliveryId });

/** Rule + firing + channel (url) + the queued delivery produced by the REAL rule-notify consumer. */
async function queued(url: string, o: { secret?: string; options?: ReturnType<typeof testOptions> } = {}) {
  const r = await rig('del');
  const ch = await seedChannel(r.orgId, { url, ...(o.secret ? { secret: o.secret } : {}) });
  const ruleId = await addRule(r);
  await linkRule(r.orgId, ruleId, ch.id);
  const firingId = await addFiring(r, ruleId);
  const h = handlers(o.options ? { options: o.options } : {});
  await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
  const [d] = await deliveriesOf(r.orgId, ch.id);
  return { r, ch, ruleId, h, d: d! };
}

describe('success path', () => {
  it('delivers once: signed body, delivery id header equals the row id, event header, user agent; the row records attempts and the HTTP status', async () => {
    const rx = await localReceiver();
    const secret = 'whsec_known_for_verification';
    const { r, ch, h, d } = await queued(rx.url, { secret });
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    expect(rx.hits).toHaveLength(1);
    const hit = rx.hits[0]!;
    expect(hit.headers['x-nexus-delivery-id']).toBe(d.id);
    expect(hit.headers['x-nexus-event']).toBe('rule.fired');
    expect(hit.headers['user-agent']).toBe('NEXUS-Webhook/1');
    expect(hit.headers['content-type']).toBe('application/json');
    expect(hit.headers.host).toBe(`hooks.example.test:${rx.port}`);
    expect(verifySignature(secret, String(hit.headers['x-nexus-signature']), hit.body)).toEqual({ ok: true });
    expect(verifySignature('whsec_wrong', String(hit.headers['x-nexus-signature']), hit.body).ok).toBe(false);
    expect(JSON.parse(hit.body)).toEqual(d.payload); // the exact stored body was signed and sent
    const after = await deliveryOf(r.orgId, d.id);
    expect(after).toMatchObject({ state: 'delivered', attempts: 1, lastHttpStatus: 200, lastError: null });
    expect(after.sentAt).not.toBeNull();
    const c = await channelOf(r.orgId, ch.id);
    expect(c.consecutiveFailures).toBe(0);
    expect(c.lastSuccessAt).not.toBeNull();
    // redelivery after delivered is a no-op
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('noop');
    expect(rx.hits).toHaveLength(1);
    await rx.close();
  });

  it('two handlers racing on one delivery send exactly once (row lock / compare-and-set)', async () => {
    const rx = await localReceiver(() => ({ status: 200, delayMs: 300 }));
    const { r, h, d } = await queued(rx.url);
    const results = await Promise.all([h.deliver.run(job(r.orgId, d.id), ctx()), h.deliver.run(job(r.orgId, d.id), ctx()), h.deliver.run(job(r.orgId, d.id), ctx())]);
    expect(results.filter((x) => x === 'delivered')).toHaveLength(1);
    expect(results.filter((x) => x === 'noop')).toHaveLength(2);
    expect(rx.hits).toHaveLength(1);
    expect((await deliveryOf(r.orgId, d.id)).attempts).toBe(1);
    await rx.close();
  });
});

describe('retry policy', () => {
  it('503, 503, 200: three attempts, retrying in between with a delayed re-enqueue in the same transaction, then delivered', async () => {
    const rx = await localReceiver((n) => ({ status: n < 3 ? 503 : 200 }));
    const { r, h, d } = await queued(rx.url);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying');
    let row = await deliveryOf(r.orgId, d.id);
    expect(row).toMatchObject({ state: 'retrying', attempts: 1, lastError: 'http_5xx', lastHttpStatus: 503 });
    expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() - 1000);
    const jobs = await deliverJobs(r.orgId, d.id);
    expect(jobs).toHaveLength(2); // the initial job and the delayed retry
    expect(jobs[1]!.start_after.getTime()).toBeGreaterThan(Date.now() - 500);
    // a job that arrives before the row is due is a no-op (the scheduled one will run)
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('noop');
    expect(rx.hits).toHaveLength(1);
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying');
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    row = await deliveryOf(r.orgId, d.id);
    expect(row).toMatchObject({ state: 'delivered', attempts: 3, lastHttpStatus: 200, lastError: null });
    expect(new Set(rx.hits.map((x) => x.headers['x-nexus-delivery-id'])).size).toBe(1); // one delivery id across every attempt
    await rx.close();
  });

  it('always 500: failed after exactly 7 attempts; the failure is recorded as a code and a status, the channel failure counter moves once', async () => {
    const rx = await localReceiver(() => ({ status: 500 }));
    const { r, ch, h, d } = await queued(rx.url);
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) { await makeDue(r.orgId, d.id); seen.push(await h.deliver.run(job(r.orgId, d.id), ctx())); }
    expect(seen).toEqual(['retrying', 'retrying', 'retrying', 'retrying', 'retrying', 'retrying', 'failed']);
    expect(rx.hits).toHaveLength(7);
    expect(await deliveryOf(r.orgId, d.id)).toMatchObject({ state: 'failed', attempts: 7, lastError: 'http_5xx', lastHttpStatus: 500, nextAttemptAt: null });
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('noop'); // terminal
    const c = await channelOf(r.orgId, ch.id);
    expect(c.consecutiveFailures).toBe(1);
    expect(c.lastFailureAt).not.toBeNull();
    await rx.close();
  });

  it('400 is permanent after ONE attempt; 410 and a 302 are permanent too', async () => {
    for (const status of [400, 410, 302]) {
      const rx = await localReceiver(() => ({ status }));
      const { r, h, d } = await queued(rx.url);
      expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('failed');
      expect(await deliveryOf(r.orgId, d.id)).toMatchObject({ state: 'failed', attempts: 1, lastHttpStatus: status, lastError: status === 302 ? 'redirect_blocked' : 'http_4xx' });
      expect(rx.hits).toHaveLength(1);
      await rx.close();
    }
  });

  it('408 and 429 are retried; 429 with Retry-After: 3 waits at least 3 seconds', async () => {
    const rx = await localReceiver((n) => (n === 1 ? { status: 429, headers: { 'retry-after': '3' } } : n === 2 ? { status: 408 } : { status: 200 }));
    const { r, h, d } = await queued(rx.url);
    const t0 = Date.now();
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying');
    const row = await deliveryOf(r.orgId, d.id);
    expect(row).toMatchObject({ lastError: 'http_429', lastHttpStatus: 429 });
    expect(row.nextAttemptAt!.getTime() - t0).toBeGreaterThanOrEqual(2500); // honours Retry-After over the 1 s test backoff
    const jobs = await deliverJobs(r.orgId, d.id);
    expect(jobs[jobs.length - 1]!.start_after.getTime() - t0).toBeGreaterThanOrEqual(2500);
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying'); // 408
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    await rx.close();
  });

  it('the backoff schedule follows the plan (30 s, 1, 2, 4, 8, 16 min, capped at 1 h) with explicit jitter inside its bounds', async () => {
    const { DEFAULT_TUNING } = await import('../src/modules/notifications/config.js');
    expect(DEFAULT_TUNING.delaysSec).toEqual([30, 60, 120, 240, 480, 960]);
    expect(DEFAULT_TUNING.maxAttempts).toBe(7);
    expect(DEFAULT_TUNING.maxDelaySec).toBe(3600);
    const rx = await localReceiver(() => ({ status: 503 }));
    for (const [rand, lo, hi] of [[0, 24, 24], [1, 36, 36], [0.5, 30, 30]] as const) {
      const { r, h, d } = await queued(rx.url, { options: testOptions({ tuning: { ...DEFAULT_TUNING, jitter: 0.2, random: () => rand } }) });
      const t0 = Date.now();
      await h.deliver.run(job(r.orgId, d.id), ctx());
      const wait = ((await deliveryOf(r.orgId, d.id)).nextAttemptAt!.getTime() - t0) / 1000;
      expect(wait, `rand ${rand}`).toBeGreaterThanOrEqual(lo - 1.5);
      expect(wait, `rand ${rand}`).toBeLessThanOrEqual(hi + 1.5);
    }
    await rx.close();
  });
});

describe('Scenario 9: failed delivery is retried and recorded', () => {
  it('receiver down (connection refused) twice, then up: attempts recorded, delivered on the third; nothing but codes is stored', async () => {
    const rx = await localReceiver((n) => ({ status: 200, body: 'SECRET-RESPONSE-BODY' + n }));
    const up = rx.port;
    await rx.close(); // the receiver is DOWN
    const { r, ch, h, d } = await queued(`http://hooks.example.test:${up}/hook`);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying');
    expect(await deliveryOf(r.orgId, d.id)).toMatchObject({ state: 'retrying', attempts: 1, lastError: 'connect_error', lastHttpStatus: null });
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('retrying');
    expect(await deliveryOf(r.orgId, d.id)).toMatchObject({ attempts: 2, lastError: 'connect_error' });
    // the receiver comes back on the same port
    const back = await localReceiver(() => ({ status: 200, body: 'SECRET-RESPONSE-BODY' }));
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET updated_at = now() WHERE id = ${ch.id}`));
    await back.close();
    const live = await localReceiver(() => ({ status: 200, body: 'SECRET-RESPONSE-BODY' }));
    // re-point the channel at the live receiver exactly as the API would (new sealed config) and let the retry succeed
    const { channelAad } = await import('../src/modules/platform/index.js');
    const { keyring } = await import('./notifications-util.js');
    const sealed = keyring.seal(JSON.stringify({ url: live.url }), channelAad(r.orgId, ch.id, 'webhook', 'config'));
    await withTenant(dbs.owner, r.orgId, (tx) => tx.update(schema.notificationChannels).set({ configEncrypted: sealed.blob, keyId: sealed.keyId }).where(sql`id = ${ch.id}`));
    await makeDue(r.orgId, d.id);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    const final = await deliveryOf(r.orgId, d.id);
    expect(final).toMatchObject({ state: 'delivered', attempts: 3, lastHttpStatus: 200 });
    // nothing from the response body was stored anywhere in the delivery row, the channel row or the audit log
    const dump = JSON.stringify([final, await channelOf(r.orgId, ch.id).then((c) => ({ ...c, configEncrypted: null, secretEncrypted: null })), await auditActionsOf(r.orgId)]);
    expect(dump).not.toContain('SECRET-RESPONSE-BODY');
    await live.close();
  });

  it('a 5xx with a body that names internals records only the code and the status (no body, no address)', async () => {
    const rx = await localReceiver(() => ({ status: 500, body: 'Traceback: /srv/app/secret.py password=hunter2 at 10.0.0.9' }));
    const { r, h, d } = await queued(rx.url);
    await h.deliver.run(job(r.orgId, d.id), ctx());
    const row = await deliveryOf(r.orgId, d.id);
    expect(JSON.stringify(row)).not.toMatch(/Traceback|hunter2|10\.0\.0\.9|secret\.py/);
    expect(row).toMatchObject({ lastError: 'http_5xx', lastHttpStatus: 500 });
    await rx.close();
  });
});

describe('SSRF and crypto at send time', () => {
  it('a destination that resolves to a private address at send time fails permanently as ssrf_blocked and nothing is sent', async () => {
    const rx = await localReceiver();
    const { r, h, d } = await queued(rx.url, { options: testOptions({ resolver: async () => [{ address: '10.0.0.5', family: 4 }] }) });
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('failed');
    expect(await deliveryOf(r.orgId, d.id)).toMatchObject({ state: 'failed', attempts: 1, lastError: 'ssrf_blocked' });
    expect(rx.hits).toHaveLength(0);
    await rx.close();
  });

  it('ciphertext sealed under an unknown key or for another channel fails permanently with a generic code', async () => {
    const rx = await localReceiver();
    const { r, h, d } = await queued(rx.url);
    const other = loadKeyring({ NEXUS_ENCRYPTION_KEYS: `zzz:${Buffer.alloc(32, 7).toString('base64')}` } as NodeJS.ProcessEnv, 'test');
    const wrongRing = handlers({ keyring: other });
    expect(await wrongRing.deliver.run(job(r.orgId, d.id), ctx())).toBe('failed');
    const row = await deliveryOf(r.orgId, d.id);
    expect(row.lastError).toBe('key_unavailable');
    expect(rx.hits).toHaveLength(0);
    await rx.close();
  });
});

describe('channel health and routing after failures', () => {
  it('10 consecutive failed deliveries auto-disable the channel (audit entry); later events record skipped: channel_disabled', async () => {
    const rx = await localReceiver(() => ({ status: 400 }));
    const r = await rig('autodis');
    const ch = await seedChannel(r.orgId, { url: rx.url });
    const ruleId = await addRule(r); await linkRule(r.orgId, ruleId, ch.id);
    const h = handlers();
    for (let i = 0; i < 10; i++) {
      const firingId = await addFiring(r, ruleId);
      await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
      const d = (await deliveriesOf(r.orgId, ch.id)).find((x) => x.dedupKey === `rf:${firingId}`)!;
      expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('failed');
    }
    const c = await channelOf(r.orgId, ch.id);
    expect(c).toMatchObject({ enabled: false, disabledReason: 'too_many_failures', consecutiveFailures: 10 });
    expect(await auditActionsOf(r.orgId, ch.id)).toEqual(['channel.auto_disabled']);
    const firingId = await addFiring(r, ruleId);
    await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
    expect((await deliveriesOf(r.orgId, ch.id)).find((x) => x.dedupKey === `rf:${firingId}`)).toMatchObject({ state: 'suppressed', skipReason: 'channel_disabled' });
    expect(rx.hits).toHaveLength(10);
    await rx.close();
  });

  it('a success resets the failure counter; test deliveries never move the counters', async () => {
    const rx = await localReceiver((n) => ({ status: n === 1 ? 400 : 200 }));
    const r = await rig('reset');
    const ch = await seedChannel(r.orgId, { url: rx.url });
    const ruleId = await addRule(r); await linkRule(r.orgId, ruleId, ch.id);
    const h = handlers();
    const run = async () => {
      const firingId = await addFiring(r, ruleId);
      await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
      return h.deliver.run(job(r.orgId, (await deliveriesOf(r.orgId, ch.id)).find((x) => x.dedupKey === `rf:${firingId}`)!.id), ctx());
    };
    expect(await run()).toBe('failed');
    expect((await channelOf(r.orgId, ch.id)).consecutiveFailures).toBe(1);
    expect(await run()).toBe('delivered');
    expect((await channelOf(r.orgId, ch.id)).consecutiveFailures).toBe(0);
    await rx.close();
  });

  it('a delivery queued before the channel was disabled or wiped becomes suppressed when its job runs, and nothing is sent', async () => {
    const rx = await localReceiver();
    const a = await queued(rx.url); const b = await queued(rx.url); const c = await queued(rx.url);
    await withTenant(dbs.owner, a.r.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET enabled = false, disabled_reason = 'manual' WHERE id = ${a.ch.id}`));
    await withTenant(dbs.owner, b.r.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET enabled = false, disabled_reason = 'organization_deleted', config_encrypted = NULL, key_id = NULL, secret_encrypted = NULL, secret_key_id = NULL, wiped_at = now() WHERE id = ${b.ch.id}`));
    await withTenant(dbs.owner, c.r.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET enabled = false, deleted_at = now(), wiped_at = now(), config_encrypted = NULL, key_id = NULL, secret_encrypted = NULL, secret_key_id = NULL WHERE id = ${c.ch.id}`));
    expect(await a.h.deliver.run(job(a.r.orgId, a.d.id), ctx())).toBe('suppressed');
    expect(await b.h.deliver.run(job(b.r.orgId, b.d.id), ctx())).toBe('suppressed');
    expect(await c.h.deliver.run(job(c.r.orgId, c.d.id), ctx())).toBe('suppressed');
    expect((await deliveryOf(a.r.orgId, a.d.id)).skipReason).toBe('channel_disabled');
    expect((await deliveryOf(b.r.orgId, b.d.id)).skipReason).toBe('channel_disabled');
    expect((await deliveryOf(c.r.orgId, c.d.id)).skipReason).toBe('channel_deleted');
    expect(rx.hits).toHaveLength(0);
    await rx.close();
  });

  it('per-channel rate limit: over the limit jobs are rescheduled WITHOUT consuming an attempt, another channel is unaffected', async () => {
    const rx = await localReceiver();
    const r = await rig('rate');
    const busy = await seedChannel(r.orgId, { url: rx.url }); const calm = await seedChannel(r.orgId, { url: rx.url });
    const ruleId = await addRule(r); await linkRule(r.orgId, ruleId, busy.id); await linkRule(r.orgId, ruleId, calm.id);
    const h = handlers({ options: testOptions({ tuning: { ...FAST_TUNING, perChannelPerMinute: 3 } }) });
    const firings: string[] = [];
    for (let i = 0; i < 5; i++) {
      const firingId = await addFiring(r, ruleId); firings.push(firingId);
      await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
    }
    const results: string[] = [];
    for (const f of firings) {
      const d = (await deliveriesOf(r.orgId, busy.id)).find((x) => x.dedupKey === `rf:${f}`)!;
      results.push(await h.deliver.run(job(r.orgId, d.id), ctx()));
    }
    expect(results).toEqual(['delivered', 'delivered', 'delivered', 'rescheduled', 'rescheduled']);
    const limited = (await deliveriesOf(r.orgId, busy.id)).filter((x) => x.state === 'queued');
    expect(limited).toHaveLength(2);
    expect(limited.every((x) => x.attempts === 0 && x.nextAttemptAt !== null)).toBe(true);
    const calmD = (await deliveriesOf(r.orgId, calm.id))[0]!;
    expect(await h.deliver.run(job(r.orgId, calmD.id), ctx())).toBe('delivered');
    await rx.close();
  });
});

describe('email channel through the DevMailer', () => {
  const cfg = { secureCookies: false } as AppConfig;
  async function emailRig(opts: { requireReal?: boolean } = {}) {
    const r = await rig('mail');
    const member = await createUser({ verified: true }); await addMember(r.orgId, member.id, 'engineer');
    const member2 = await createUser({ verified: true }); await addMember(r.orgId, member2.id, 'viewer');
    const unverified = await createUser({ verified: false }); await addMember(r.orgId, unverified.id, 'viewer');
    const outsider = await createUser({ verified: true });
    const mailer = new DevMailer(cfg);
    const ch = await seedChannel(r.orgId, { type: 'email', recipients: [member.id, member2.id, unverified.id, outsider.id] });
    const ruleId = await addRule(r); await linkRule(r.orgId, ruleId, ch.id);
    const h = handlers({ mailer, options: testOptions({ requireRealMailer: opts.requireReal ?? false }) });
    const firingId = await addFiring(r, ruleId);
    await h.notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false }, ctx());
    const d = (await deliveriesOf(r.orgId, ch.id))[0]!;
    return { r, ch, h, d, mailer, member, member2, unverified, outsider, ruleId };
  }

  it('each verified MEMBER gets exactly one plain-text message; a non-member and an unverified member are skipped; a removed member stops receiving', async () => {
    const { r, h, d, mailer, member, member2, unverified, outsider } = await emailRig();
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    const to = mailer.outbox.map((m) => m.to).sort();
    expect(to).toEqual([member.email, member2.email].sort());
    expect(to).not.toContain(unverified.email);
    expect(to).not.toContain(outsider.email);
    expect(mailer.outbox.every((m) => m.kind === 'incident_notification' && /^\[NEXUS\]/.test(m.subject) && !/<[a-z]+/i.test(m.text))).toBe(true);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('noop');
    expect(mailer.outbox).toHaveLength(2);
    // member2 is removed from the organization: the NEXT delivery (resolved at send time) skips them
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`DELETE FROM organization_members WHERE user_id = ${member2.id}`));
    const ruleId2 = await addRule(r); await linkRule(r.orgId, ruleId2, (await deliveriesOf(r.orgId))[0]!.channelId);
    const f2 = await addFiring(r, ruleId2);
    await h.notify.run({ organizationId: r.orgId, firingId: f2, ruleId: ruleId2, incidentId: null, suppressed: false }, ctx());
    const d2 = (await deliveriesOf(r.orgId)).find((x) => x.dedupKey === `rf:${f2}`)!;
    mailer.clear();
    expect(await h.deliver.run(job(r.orgId, d2.id), ctx())).toBe('delivered');
    expect(mailer.outbox.map((m) => m.to)).toEqual([member.email]);
  });

  it('no remaining member = permanent failure no_recipients; a development mailer in a production-like configuration is email_provider_not_configured (nothing sent)', async () => {
    const x = await emailRig();
    await withTenant(dbs.owner, x.r.orgId, (tx) => tx.execute(sql`DELETE FROM organization_members WHERE user_id IN (${x.member.id}, ${x.member2.id}, ${x.unverified.id})`));
    expect(await x.h.deliver.run(job(x.r.orgId, x.d.id), ctx())).toBe('failed');
    expect(await deliveryOf(x.r.orgId, x.d.id)).toMatchObject({ lastError: 'no_recipients', attempts: 1 });
    const y = await emailRig({ requireReal: true });
    expect(await y.h.deliver.run(job(y.r.orgId, y.d.id), ctx())).toBe('failed');
    expect(await deliveryOf(y.r.orgId, y.d.id)).toMatchObject({ lastError: 'email_provider_not_configured' });
    expect(y.mailer.outbox).toHaveLength(0);
  });
});

describe('crash recovery and poison cases', () => {
  it('a delivery stuck in sending (worker died between T1 and T2) is found by the stale listing, re-enqueued, and delivered; a fresh sending row is left alone', async () => {
    const rx = await localReceiver();
    const { r, h, d } = await queued(rx.url);
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET state = 'sending', attempts = 1, updated_at = now() WHERE id = ${d.id}`));
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('noop'); // lease still valid: someone is sending
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET updated_at = now() - interval '5 minutes' WHERE id = ${d.id}`));
    // Hygiene for the shared dev database: the stale listing is capped (200, oldest first), so leftovers from earlier runs could hide this row. Close other tenants' stale rows per tenant, under RLS (owner role, tenant context; FORCE RLS stays on).
    const left = await dbs.worker.execute(sql`select * from public.notification_stale_deliveries(1000)`);
    for (const o of new Set((left.rows as Array<{ organization_id: string }>).map((x) => x.organization_id))) {
      if (o === r.orgId) continue;
      await withTenant(dbs.owner, o, (tx) => tx.execute(sql`UPDATE notification_deliveries SET state = 'failed', updated_at = now() WHERE state IN ('queued','sending','retrying') AND updated_at < now() - interval '2 minutes'`));
    }
    const task = new RecoverDeliveriesTask(new JobHandlerRegistry());
    const n = await task.recover(ctx());
    expect(n).toBeGreaterThanOrEqual(1);
    const jobs = await deliverJobs(r.orgId, d.id);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(await h.deliver.run(job(r.orgId, d.id), ctx())).toBe('delivered');
    expect((await deliveryOf(r.orgId, d.id)).attempts).toBe(2);
    expect(rx.hits).toHaveLength(1);
    await rx.close();
  });

  it('stale listing returns ids of ACTIVE rows only and nothing else (no payload, no terminal rows)', async () => {
    const rx = await localReceiver();
    const { r, h, d } = await queued(rx.url);
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET created_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' WHERE id = ${d.id}`));
    const q = await dbs.worker.execute(sql`select * from public.notification_stale_deliveries(1000)`);
    expect(Object.keys(q.rows[0]!).sort()).toEqual(['delivery_id', 'organization_id']);
    expect(q.rows.some((x) => (x as { delivery_id: string }).delivery_id === d.id)).toBe(true);
    await h.deliver.run(job(r.orgId, d.id), ctx());
    const q2 = await dbs.worker.execute(sql`select * from public.notification_stale_deliveries(1000)`);
    expect(q2.rows.some((x) => (x as { delivery_id: string }).delivery_id === d.id)).toBe(false);
    await rx.close();
  });

  it('poison: malformed payload, an unknown delivery id and a delivery of ANOTHER tenant dead-letter on the first failure; nothing is sent', async () => {
    const rx = await localReceiver();
    const a = await queued(rx.url); const b = await rig('del-b');
    const poison = expect.objectContaining({ name: 'PoisonError' });
    await expect(a.h.deliver.run({ organizationId: 'nope' }, ctx())).rejects.toEqual(poison);
    await expect(a.h.deliver.run(job(a.r.orgId, uuidv7()), ctx())).rejects.toEqual(poison);
    await expect(a.h.deliver.run(job(b.orgId, a.d.id), ctx())).rejects.toEqual(poison); // payload names tenant B, the delivery is tenant A's
    expect(rx.hits).toHaveLength(0);
    expect((await deliveryOf(a.r.orgId, a.d.id)).state).toBe('queued');
    await sleep(10);
    await rx.close();
  });
});
