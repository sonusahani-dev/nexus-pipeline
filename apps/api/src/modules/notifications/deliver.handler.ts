import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { z } from 'zod';
import {
  CryptoError, JOB_QUEUES, JobHandlerRegistry, KEYRING, MAILER, PoisonError, channelAad, recordAudit, type JobContext, type JobHandler, type JobSender, type Keyring, type Mailer,
} from '../platform/index.js';
import { NOTIFY_OPTIONS, emailAvailable, type NotifyOptions } from './config.js';
import { buildEmail, type WebhookBody } from './payload.js';
import { signatureHeader } from './signer.js';
import { isRetryableCode, sendWebhook } from './ssrf.js';

/** Result of one attempt. `code` is a generic vocabulary word (never a body, address or message). */
interface SendOutcome { ok: boolean; status?: number; code?: string; retryAfterSec?: number }

const C = schema.notificationChannels;
const D = schema.notificationDeliveries;
const payloadSchema = z.object({ organizationId: z.string().regex(/^[0-9a-f-]{36}$/i), deliveryId: z.string().regex(/^[0-9a-f-]{36}$/i) });

export type DeliverResult = 'noop' | 'delivered' | 'retrying' | 'failed' | 'suppressed' | 'rescheduled' | 'superseded';

interface Claim {
  attempts: number;
  type: string;
  channelId: string;
  eventType: string;
  kind: string;
  payload: WebhookBody;
  config: Buffer;
  keyId: string;
  secret: Buffer | null;
  secretKeyId: string | null;
}

/** A tiny counting semaphore: at most N concurrent webhook sends per organization per worker process (plan B3.3 rate limits). */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); } finally { this.active--; this.waiters.shift()?.(); }
  }
}

/**
 * `deliver-notification` consumer: the delivery state machine (plan B3.3/B3.5, owner task text).
 *
 *   queued -> sending -> delivered | retrying -> sending ... | failed          (suppressed is terminal and set by the router or here)
 *
 * T1 (tenant tx): lock the row `FOR UPDATE SKIP LOCKED`; proceed only for `queued`/`retrying` that are due, or `sending` whose lease expired (crash
 * between T1 and T2); a concurrent worker holding the lock, a fresh `sending` row and every terminal state are no-ops, so redelivery and concurrent
 * handlers deliver at most once per attempt. The row becomes `sending`, attempts + 1; commit. No DB transaction is held during I/O.
 * I/O: decrypt (AAD bound to organization, channel, type), re-validate the destination with FRESH DNS, sign, send. T2 (tenant tx): compare-and-set
 * on (state = sending, attempts = N) to `delivered`, `retrying` (+ the delayed re-enqueue in the same tx) or `failed`; channel health counters.
 * Only generic codes and the HTTP status are recorded, never a response body or an address. Queue `retryLimit 0`: THIS handler owns retries.
 */
@Injectable()
export class DeliverNotificationHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.deliverNotification;
  private readonly sems = new Map<string, Semaphore>();

  constructor(
    @Inject(JobHandlerRegistry) registry: JobHandlerRegistry,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(NOTIFY_OPTIONS) private readonly opts: NotifyOptions,
    @Optional() @Inject(MAILER) private readonly mailer?: Mailer,
  ) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> { await this.run(data, ctx); }

  async run(data: unknown, ctx: Pick<JobContext, 'db' | 'sender'>): Promise<DeliverResult> {
    const parsed = payloadSchema.safeParse(data);
    if (!parsed.success) throw new PoisonError('deliver-notification payload is malformed');
    const { organizationId: org, deliveryId } = parsed.data;
    const t = this.opts.tuning;

    const claimed = await withTenant(ctx.db, org, async (tx): Promise<Claim | DeliverResult> => {
      const locked = await tx.execute(sql`SELECT d.id, d.channel_id, d.kind, d.event_type, d.state, d.attempts, d.payload, d.created_at,
          (d.next_attempt_at IS NULL OR d.next_attempt_at <= now() + interval '250 milliseconds') AS due,
          (d.updated_at < now() - make_interval(secs => ${t.sendingLeaseSec})) AS lease_expired,
          (d.created_at < now() - make_interval(secs => ${t.rateLimitMaxWaitSec})) AS too_old
        FROM notification_deliveries d WHERE d.organization_id = ${org} AND d.id = ${deliveryId} FOR UPDATE SKIP LOCKED`);
      const d = locked.rows[0] as { id: string; channel_id: string; kind: string; event_type: string; state: string; attempts: number; payload: WebhookBody; due: boolean; lease_expired: boolean; too_old: boolean } | undefined;
      if (!d) {
        const exists = await tx.select({ id: D.id }).from(D).where(and(eq(D.organizationId, org), eq(D.id, deliveryId)));
        if (exists.length === 0) throw new PoisonError('delivery not found in the payload organization'); // missing, or another tenant's id: indistinguishable
        return 'noop'; // locked by a concurrent handler
      }
      if (d.state === 'delivered' || d.state === 'failed' || d.state === 'suppressed') return 'noop';
      if (d.state === 'sending' && !d.lease_expired) return 'noop';
      if ((d.state === 'queued' || d.state === 'retrying') && !d.due) return 'noop';

      const [ch] = await tx.select().from(C).where(and(eq(C.organizationId, org), eq(C.id, d.channel_id)));
      const unusable = !ch ? 'channel_deleted' : ch.deletedAt ? 'channel_deleted' : !ch.enabled ? 'channel_disabled' : !ch.configEncrypted || !ch.keyId || ch.wipedAt ? 'channel_unusable' : null;
      if (unusable || !ch) {
        await tx.update(D).set({ state: 'suppressed', skipReason: unusable ?? 'channel_deleted', nextAttemptAt: null, updatedAt: sql`now()` as unknown as Date }).where(and(eq(D.organizationId, org), eq(D.id, deliveryId)));
        return 'suppressed';
      }

      if (d.kind !== 'test') {
        const recent = await tx.execute(sql`SELECT count(*)::int AS n FROM notification_deliveries
          WHERE organization_id = ${org} AND channel_id = ${d.channel_id} AND kind <> 'test' AND id <> ${deliveryId}
            AND ((state = 'delivered' AND sent_at > now() - interval '60 seconds') OR (state = 'sending' AND updated_at > now() - interval '60 seconds'))`);
        if ((recent.rows[0] as { n: number }).n >= t.perChannelPerMinute) {
          if (d.too_old) {
            await tx.update(D).set({ state: 'failed', lastError: 'rate_limited', nextAttemptAt: null, updatedAt: sql`now()` as unknown as Date }).where(and(eq(D.organizationId, org), eq(D.id, deliveryId)));
            return 'failed';
          }
          await tx.update(D).set({ nextAttemptAt: sql`now() + make_interval(secs => ${t.rateLimitRescheduleSec})` as unknown as Date, updatedAt: sql`now()` as unknown as Date }).where(and(eq(D.organizationId, org), eq(D.id, deliveryId)));
          await ctx.sender.send(tx, JOB_QUEUES.deliverNotification, { organizationId: org, deliveryId }, { startAfter: t.rateLimitRescheduleSec }); // does not consume an attempt
          return 'rescheduled';
        }
      }
      await tx.update(D).set({ state: 'sending', attempts: d.attempts + 1, updatedAt: sql`now()` as unknown as Date }).where(and(eq(D.organizationId, org), eq(D.id, deliveryId)));
      return {
        attempts: d.attempts + 1, type: ch.type, channelId: ch.id, eventType: d.event_type, kind: d.kind, payload: d.payload,
        config: ch.configEncrypted!, keyId: ch.keyId!, secret: ch.secretEncrypted, secretKeyId: ch.secretKeyId,
      };
    });
    if (typeof claimed === 'string') return claimed;

    // ---------------------------------------------------------------- I/O (no transaction held)
    const outcome = await this.attempt(ctx.db, org, deliveryId, claimed);

    // ---------------------------------------------------------------- T2
    return withTenant(ctx.db, org, (tx) => this.finish(tx, ctx.sender, org, deliveryId, claimed, outcome));
  }

  private sem(org: string): Semaphore {
    let s = this.sems.get(org);
    if (!s) { s = new Semaphore(2); this.sems.set(org, s); }
    return s;
  }

  private async attempt(db: Db, org: string, deliveryId: string, c: Claim): Promise<SendOutcome> {
    let config: Record<string, unknown>;
    let secret: string | undefined;
    try {
      config = JSON.parse(this.keyring.open(c.config, c.keyId, channelAad(org, c.channelId, c.type, 'config')).toString('utf8')) as Record<string, unknown>;
      if (c.type === 'webhook') {
        if (!c.secret || !c.secretKeyId) return { ok: false, code: 'secret_missing' };
        secret = this.keyring.open(c.secret, c.secretKeyId, channelAad(org, c.channelId, c.type, 'secret')).toString('utf8');
      }
    } catch (e) {
      return { ok: false, code: e instanceof CryptoError && e.code === 'unknown_key' ? 'key_unavailable' : 'decrypt_failed' };
    }
    return c.type === 'webhook' ? this.sem(org).run(() => this.sendWebhook(deliveryId, c, String(config.url ?? ''), secret!)) : this.sendEmail(db, org, c, config);
  }

  private sendWebhook(deliveryId: string, c: Claim, url: string, secret: string): Promise<SendOutcome> {
    const body = Buffer.from(JSON.stringify(c.payload), 'utf8');
    return sendWebhook(
      {
        url, body,
        headers: {
          'content-type': 'application/json', 'user-agent': 'NEXUS-Webhook/1', 'x-nexus-delivery-id': deliveryId, 'x-nexus-event': c.eventType,
          'x-nexus-signature': signatureHeader(secret, body),
        },
      },
      { ...this.opts.url, ...(this.opts.resolver ? { resolver: this.opts.resolver } : {}), ...(this.opts.testCa ? { testCa: this.opts.testCa } : {}),
        ...(this.opts.connectTimeoutMs ? { connectTimeoutMs: this.opts.connectTimeoutMs } : {}), ...(this.opts.totalTimeoutMs ? { totalTimeoutMs: this.opts.totalTimeoutMs } : {}) },
    );
  }

  private async sendEmail(db: Db, org: string, c: Claim, config: Record<string, unknown>): Promise<SendOutcome> {
    if (!this.mailer || !emailAvailable(this.mailer, this.opts)) return { ok: false, code: 'email_provider_not_configured' };
    const ids = Array.isArray(config.recipient_user_ids) ? (config.recipient_user_ids as unknown[]).filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)).slice(0, 10) : [];
    // Recipients are resolved NOW (a member removed since the channel was created stops receiving): verified, enabled members of this tenant only.
    const rows = ids.length === 0 ? [] : await withTenant(db, org, async (tx) => {
      const list = sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);
      return (await tx.execute(sql`select email from public.channel_recipient_emails(${org}::uuid, ARRAY[${list}]::uuid[])`)).rows as Array<{ email: string }>;
    });
    if (rows.length === 0) return { ok: false, code: 'no_recipients' };
    const mail = buildEmail(c.payload);
    try {
      for (const r of rows) {
        await this.mailer.send({ to: r.email, kind: c.kind === 'test' ? 'channel_test' : 'incident_notification', subject: mail.subject, text: mail.text, ...(mail.link ? { link: mail.link } : {}) });
      }
      return { ok: true };
    } catch (e) {
      const retryable = (e as { retryable?: unknown }).retryable === true;
      return { ok: false, code: retryable ? 'connect_error' : 'mail_rejected' };
    }
  }

  private nextDelaySec(attempts: number, retryAfterSec: number | undefined): number {
    const t = this.opts.tuning;
    const base = t.delaysSec[Math.min(attempts - 1, t.delaysSec.length - 1)] ?? 30;
    const jittered = base * (1 + t.jitter * (2 * t.random() - 1));
    return Math.max(1, Math.ceil(Math.min(Math.max(jittered, retryAfterSec ?? 0), t.maxDelaySec)));
  }

  private async finish(tx: TenantTx, sender: JobSender, org: string, deliveryId: string, c: Claim, o: SendOutcome): Promise<DeliverResult> {
    const t = this.opts.tuning;
    const now = sql`now()` as unknown as Date;
    const cas = and(eq(D.organizationId, org), eq(D.id, deliveryId), eq(D.state, 'sending'), eq(D.attempts, c.attempts));
    if (o.ok) {
      const rows = await tx.update(D).set({ state: 'delivered', sentAt: now, updatedAt: now, nextAttemptAt: null, lastError: null, lastHttpStatus: o.status ?? null }).where(cas).returning({ id: D.id });
      if (rows.length === 0) return 'superseded';
      if (c.kind !== 'test') await tx.update(C).set({ consecutiveFailures: 0, lastSuccessAt: now, updatedAt: now }).where(and(eq(C.organizationId, org), eq(C.id, c.channelId)));
      return 'delivered';
    }
    const code = o.code ?? 'connect_error';
    if (isRetryableCode(code) && c.attempts < t.maxAttempts) {
      const delay = this.nextDelaySec(c.attempts, o.retryAfterSec);
      const rows = await tx.update(D).set({ state: 'retrying', lastError: code, lastHttpStatus: o.status ?? null, nextAttemptAt: sql`now() + make_interval(secs => ${delay})` as unknown as Date, updatedAt: now }).where(cas).returning({ id: D.id });
      if (rows.length === 0) return 'superseded';
      await sender.send(tx, JOB_QUEUES.deliverNotification, { organizationId: org, deliveryId }, { startAfter: delay });
      return 'retrying';
    }
    const rows = await tx.update(D).set({ state: 'failed', lastError: code, lastHttpStatus: o.status ?? null, nextAttemptAt: null, updatedAt: now }).where(cas).returning({ id: D.id });
    if (rows.length === 0) return 'superseded';
    if (c.kind !== 'test') {
      const [ch] = await tx.update(C).set({ consecutiveFailures: sql`${C.consecutiveFailures} + 1` as unknown as number, lastFailureAt: now, updatedAt: now })
        .where(and(eq(C.organizationId, org), eq(C.id, c.channelId))).returning({ n: C.consecutiveFailures, enabled: C.enabled });
      if (ch && ch.enabled && ch.n >= t.autoDisableAfter) {
        await tx.update(C).set({ enabled: false, disabledReason: 'too_many_failures', updatedAt: now }).where(and(eq(C.organizationId, org), eq(C.id, c.channelId)));
        await recordAudit(tx, { organizationId: org, actorType: 'system', action: 'channel.auto_disabled', targetType: 'channel', targetId: c.channelId, data: { reason: 'too_many_failures', consecutive_failures: ch.n } });
      }
    }
    return 'failed';
  }
}
