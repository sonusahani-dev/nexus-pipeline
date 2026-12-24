import { KEYRING, loadKeyring, type Keyring, type Mailer } from '../platform/index.js';
import { defaultResolver, defaultUrlPolicy, type Resolver, type UrlPolicy } from './ssrf.js';
import type { SecureContextOptions } from 'node:tls';

/** Delivery tuning (plan B3.3 "Delivery semantics" and "Rate limits"). Every field has the plan's value as default; tests shrink the delays. */
export interface DeliveryTuning {
  maxAttempts: number;
  /** Delay before attempt n+1 (seconds), index n-1; the last entry repeats. Capped at `maxDelaySec`. */
  delaysSec: number[];
  maxDelaySec: number;
  /** +/- fraction of explicit jitter applied by the handler (pg-boss jitter is unproven, S-1). */
  jitter: number;
  random: () => number;
  /** Auto-disable a channel after this many consecutive failed (dead) deliveries. */
  autoDisableAfter: number;
  /** Max non-test sends per channel per minute; over the limit the job is rescheduled without consuming an attempt. */
  perChannelPerMinute: number;
  rateLimitRescheduleSec: number;
  /** A delivery still waiting for rate-limit headroom after this long is failed `rate_limited`. */
  rateLimitMaxWaitSec: number;
  /** A `sending` row older than this is considered abandoned (crash between T1 and T2). */
  sendingLeaseSec: number;
  testSendsPerWindow: number;
  testSendWindowSec: number;
}

export const DEFAULT_TUNING: DeliveryTuning = {
  maxAttempts: 7,
  delaysSec: [30, 60, 120, 240, 480, 960],
  maxDelaySec: 3600,
  jitter: 0.2,
  random: Math.random,
  autoDisableAfter: 10,
  perChannelPerMinute: 30,
  rateLimitRescheduleSec: 15,
  rateLimitMaxWaitSec: 30 * 60,
  sendingLeaseSec: 60,
  testSendsPerWindow: 5,
  testSendWindowSec: 600,
};

export interface NotifyOptions {
  url: UrlPolicy;
  resolver: Resolver;
  /** TEST SEAM (never honoured in production): CA of a local https receiver. */
  testCa?: SecureContextOptions['ca'];
  tuning: DeliveryTuning;
  /** Email channels need a real transport: in production-like configuration a development mailer yields 409 `email_provider_not_configured`. */
  requireRealMailer: boolean;
  /** Overrides the connect/total timeouts of the sender (tests). */
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
}
export const NOTIFY_OPTIONS = Symbol('NOTIFY_OPTIONS');

export function defaultNotifyOptions(env: NodeJS.ProcessEnv = process.env): NotifyOptions {
  const nodeEnv = env.NODE_ENV ?? 'development';
  return { url: defaultUrlPolicy(env), resolver: defaultResolver, tuning: DEFAULT_TUNING, requireRealMailer: nodeEnv === 'production' };
}

/** The in-memory development mailer is recognised structurally (it keeps an `outbox`); notifications may not import identity. */
export const isDevMailer = (m: Mailer | undefined): boolean => !!m && Array.isArray((m as { outbox?: unknown }).outbox);

/** True when an email channel can actually deliver in this process. */
export const emailAvailable = (m: Mailer | undefined, o: Pick<NotifyOptions, 'requireRealMailer'>): boolean => !!m && !(o.requireRealMailer && isDevMailer(m));

/** Provider factory shared by the API and the worker composition. Production refuses to start without a valid keyring (loadKeyring throws). */
export const keyringProvider = { provide: KEYRING, useFactory: (): Keyring => loadKeyring(process.env) };
export const notifyOptionsProvider = { provide: NOTIFY_OPTIONS, useFactory: (): NotifyOptions => defaultNotifyOptions(process.env) };
