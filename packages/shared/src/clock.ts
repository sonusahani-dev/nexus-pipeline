import { CLOCK } from './limits.js';

export type ClockFlag = 'late' | 'clock_skew_clamped';
export type ClockResult = { ok: true; occurredAt: Date; flags: ClockFlag[] } | { ok: false; code: 'timestamp_too_old' };

/**
 * ADR-004 3.7, applied ONCE at acceptance so the stored batch is immutable input for workers and replays:
 * inside [receipt - 24 h, receipt + 5 min] accepted as given; later than +5 min is clamped to receipt and flagged;
 * older than 24 h is rejected per event; older than 120 s is flagged `late`.
 */
export function applyClockPolicy(occurredAt: Date, receivedAt: Date): ClockResult {
  const t = occurredAt.getTime();
  const r = receivedAt.getTime();
  if (t > r + CLOCK.maxFutureMs) return { ok: true, occurredAt: new Date(r), flags: ['clock_skew_clamped'] };
  if (t < r - CLOCK.maxAgeMs) return { ok: false, code: 'timestamp_too_old' };
  return { ok: true, occurredAt, flags: r - t > CLOCK.lateAfterMs ? ['late'] : [] };
}
