import { randomBytes } from 'node:crypto';
import { Logger, type OnModuleDestroy, type Provider } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { CONFIG, MAILER, type AppConfig, type Mailer, type MailMessage } from '../platform/index.js';
import { MAIL_CONFIG, isPlainAddress, loadMailConfig, parseFrom, type MailConfig, type SmtpConfig } from './mail-config.js';
import { DevMailer } from './mailer.js';

export const MAIL_CONNECTION_TIMEOUT_MS = 10_000;
export const MAIL_SEND_TIMEOUT_MS = 20_000;

export type MailDeliveryErrorCode = 'invalid_message' | 'connection' | 'timeout' | 'auth' | 'tls' | 'rejected' | 'temporary' | 'queue_full' | 'unknown';

/** Typed delivery failure. The message is built from a fixed vocabulary plus numeric/status codes: never from relay text, addresses, credentials or bodies. */
export class MailDeliveryError extends Error {
  constructor(readonly code: MailDeliveryErrorCode, readonly retryable: boolean, detail?: string) {
    super(`mail delivery failed: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'MailDeliveryError';
  }
}

/** True when the value could break out of a header (CR, LF, NUL or other C0/DEL control characters). */
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
export function hasHeaderBreak(value: string): boolean { return CONTROL.test(value); }

/** Rejects anything that could inject headers or extra recipients. Throws MailDeliveryError('invalid_message'). */
export function assertSafeMessage(m: MailMessage): void {
  if (typeof m.to !== 'string' || !isPlainAddress(m.to)) throw new MailDeliveryError('invalid_message', false, 'recipient');
  if (typeof m.subject !== 'string' || m.subject.length === 0 || m.subject.length > 255 || hasHeaderBreak(m.subject)) throw new MailDeliveryError('invalid_message', false, 'subject');
  if (typeof m.text !== 'string' || m.text.length === 0 || m.text.length > 20_000 || m.text.includes('\0')) throw new MailDeliveryError('invalid_message', false, 'body');
  if (m.link !== undefined && (typeof m.link !== 'string' || hasHeaderBreak(m.link) || !/^https?:\/\//i.test(m.link))) throw new MailDeliveryError('invalid_message', false, 'link');
}

/** Maps a transport error to a typed error WITHOUT copying err.message / err.response (they can echo addresses or relay text). */
export function classifyTransportError(e: unknown): MailDeliveryError {
  if (e instanceof MailDeliveryError) return e;
  const err = (e ?? {}) as { code?: unknown; responseCode?: unknown };
  const code = typeof err.code === 'string' ? err.code.replace(/[^A-Z0-9_]/gi, '').slice(0, 24) : '';
  const rc = typeof err.responseCode === 'number' ? err.responseCode : undefined;
  if (code === 'EAUTH') return new MailDeliveryError('auth', false, code);
  if (code === 'ETLS' || code === 'ESTARTTLS' || code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'CERT_HAS_EXPIRED') return new MailDeliveryError('tls', false, code);
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ECONNECTIONTIMEOUT') return new MailDeliveryError('timeout', true, code);
  if (rc !== undefined && rc >= 400 && rc < 500) return new MailDeliveryError('temporary', true, `status ${rc}`);
  if (rc !== undefined && rc >= 500) return new MailDeliveryError('rejected', false, `status ${rc}`);
  if (['ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'ESOCKET', 'EDNS', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) return new MailDeliveryError('connection', true, code);
  return new MailDeliveryError('unknown', false, code || undefined);
}

export interface SmtpMailerOptions {
  /** Pending + in-flight bound. Beyond it new messages are dropped with a logged `queue_full`. Default 200. */
  maxPending?: number;
  /** Parallel SMTP deliveries. Default 2. */
  concurrency?: number;
  /** Delay before retry n (ms). Length = number of retries. Default [1000, 5000] (3 attempts in total). */
  retryDelaysMs?: number[];
  sendTimeoutMs?: number;
}

/** Builds the nodemailer options for a validated config. TLS is mandatory; certificate verification is never disabled. */
export function transportOptions(c: SmtpConfig) {
  return {
    host: c.host,
    port: c.port,
    secure: c.secure,
    ...(c.insecureLoopback ? { ignoreTLS: true } : { requireTLS: !c.secure }),
    ...(c.user !== undefined && c.password !== undefined ? { auth: { user: c.user, pass: c.password } } : {}),
    connectionTimeout: MAIL_CONNECTION_TIMEOUT_MS,
    greetingTimeout: MAIL_CONNECTION_TIMEOUT_MS,
    socketTimeout: MAIL_SEND_TIMEOUT_MS,
    tls: { minVersion: 'TLSv1.2' as const },
    disableFileAccess: true,
    disableUrlAccess: true,
    pool: false,
  };
}

interface Job { id: string; message: MailMessage; attempt: number }

/**
 * SMTP transport behind the Mailer port.
 *
 * Delivery model: FIRE-AND-FORGET through a bounded in-process queue. `send()` validates the message synchronously (header injection is
 * rejected with a typed error: a programming/validation fault, never dependent on whether an account exists), enqueues and returns
 * immediately. Delivery, bounded retries (transient failures only) and failure logging happen in the background, so the HTTP response
 * time and shape of register / resend / forgot-password / invite are identical whether the relay is up, slow, down or the address exists:
 * delivery success is not an observable of the request. Known trade-off: a queued message is lost if the process dies (callers can
 * re-request; tokens stay valid). `deliver()` is the awaited variant (throws MailDeliveryError) used by tests and tooling.
 */
export class SmtpMailer implements Mailer, OnModuleDestroy {
  private readonly log = new Logger('SmtpMailer');
  private readonly queue: Job[] = [];
  private active = 0;
  private closed = false;
  private readonly timers = new Set<NodeJS.Timeout>();
  private idleWaiters: Array<() => void> = [];
  private readonly maxPending: number;
  private readonly concurrency: number;
  private readonly retryDelays: number[];
  private readonly sendTimeoutMs: number;
  private pending = 0;

  constructor(private readonly transport: Pick<Transporter, 'sendMail' | 'close'>, private readonly from: string, private readonly fromAddress: string, options: SmtpMailerOptions = {}) {
    this.maxPending = options.maxPending ?? 200;
    this.concurrency = options.concurrency ?? 2;
    this.retryDelays = options.retryDelaysMs ?? [1000, 5000];
    this.sendTimeoutMs = options.sendTimeoutMs ?? MAIL_SEND_TIMEOUT_MS;
    if (!parseFrom(from) || !isPlainAddress(fromAddress)) throw new MailDeliveryError('invalid_message', false, 'from');
  }

  static fromConfig(c: SmtpConfig, options?: SmtpMailerOptions): SmtpMailer {
    return new SmtpMailer(createTransport(transportOptions(c)), c.from, c.fromAddress, options);
  }

  async send(message: MailMessage): Promise<void> {
    assertSafeMessage(message);
    if (this.closed || this.pending >= this.maxPending) {
      this.log.error(`mail dropped kind=${message.kind} reason=${this.closed ? 'closed' : 'queue_full'}`);
      return;
    }
    this.pending++;
    this.queue.push({ id: randomBytes(6).toString('hex'), message: { to: message.to, kind: message.kind, subject: message.subject, text: message.text, ...(message.link !== undefined ? { link: message.link } : {}) }, attempt: 0 });
    setImmediate(() => this.pump());
  }

  /** Awaited single delivery, no queue, no retry. Throws MailDeliveryError (redacted). */
  async deliver(message: MailMessage): Promise<void> {
    assertSafeMessage(message);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.transport.sendMail({
          from: this.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          envelope: { from: this.fromAddress, to: [message.to] },
          headers: { 'Auto-Submitted': 'auto-generated' },
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject({ code: 'ETIMEDOUT' }), this.sendTimeoutMs); }),
      ]);
    } catch (e) {
      throw classifyTransportError(e);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Resolves when the queue is empty and nothing is in flight or waiting for a retry (tests, graceful shutdown). */
  idle(): Promise<void> {
    if (this.pending === 0) return Promise.resolve();
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.queue.length = 0;
    this.pending = this.active;
    try { this.transport.close(); } catch { /* nothing to close */ }
    this.settle();
  }

  private pump(): void {
    while (!this.closed && this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.active++;
      void this.run(job).finally(() => { this.active--; this.pump(); });
    }
  }

  private async run(job: Job): Promise<void> {
    job.attempt++;
    try {
      await this.deliver(job.message);
      this.log.log(`mail sent kind=${job.message.kind} id=${job.id}`);
      this.done();
    } catch (e) {
      const err = e as MailDeliveryError;
      if (err.retryable && !this.closed && job.attempt <= this.retryDelays.length) {
        const t = setTimeout(() => { this.timers.delete(t); if (this.closed) return this.done(); this.queue.push(job); this.pump(); }, this.retryDelays[job.attempt - 1]);
        t.unref?.();
        this.timers.add(t);
        this.log.warn(`mail delivery attempt ${job.attempt} failed kind=${job.message.kind} id=${job.id} code=${err.code}; will retry`);
        return;
      }
      this.log.error(`mail delivery failed kind=${job.message.kind} id=${job.id} attempts=${job.attempt} code=${err.code}`);
      this.done();
    }
  }

  private done(): void {
    this.pending = Math.max(0, this.pending - 1);
    this.settle();
  }

  private settle(): void {
    if (this.pending > 0) return;
    const w = this.idleWaiters; this.idleWaiters = [];
    for (const f of w) f();
  }
}

/**
 * Nest providers for the mail transport. Used by IdentityModule. `MAIL_CONFIG` is resolved at module init, so an invalid configuration
 * (and ANY production configuration other than a complete, TLS-protected smtp one) aborts application start-up.
 */
export const mailProviders: Provider[] = [
  { provide: MAIL_CONFIG, inject: [CONFIG], useFactory: (cfg: AppConfig): MailConfig => loadMailConfig(process.env, cfg.nodeEnv) },
  {
    provide: MAILER,
    inject: [MAIL_CONFIG, DevMailer],
    useFactory: (mc: MailConfig, dev: DevMailer): Mailer => (mc.transport === 'smtp' ? SmtpMailer.fromConfig(mc) : dev),
  },
];

