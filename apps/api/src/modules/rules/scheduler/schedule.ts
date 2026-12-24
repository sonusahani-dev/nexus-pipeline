import { isUuid } from '@nexus/database';
import { RULE_LATENESS_S } from '@nexus/shared';
import { PoisonError } from '../../platform/index.js';

/** Pure helpers of the scheduled evaluator (plan A2.5, task 3.16). No I/O. */

/** Sweep cadence and the tick grid: ticks are floored to 30 s, the smallest `eval_interval_seconds`. */
export const SWEEP_INTERVAL_MS = 30_000;
/** Consecutive clear evaluations before a firing rule goes back to `ok` (plan A2.5: "back to ok after 2"). */
export const HYSTERESIS_CLEAR_EVALUATIONS = 2;

export const floorTick = (ms: number, grid = SWEEP_INTERVAL_MS): number => Math.floor(ms / grid) * grid;

export interface EvaluateRulesPayload { organizationId: string; tickAt: string }

const bad = (m: string) => new PoisonError(`evaluate-rules: ${m}`);

/** Strict structural validation; a malformed payload cannot succeed on retry, so it dead-letters. Ids and a timestamp only. */
export function parseEvaluateRulesPayload(data: unknown): EvaluateRulesPayload {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('payload is not an object');
  const d = data as Record<string, unknown>;
  if (!isUuid(d.organizationId)) throw bad('organizationId is not a uuid');
  if (typeof d.tickAt !== 'string' || Number.isNaN(Date.parse(d.tickAt))) throw bad('tickAt is not a timestamp');
  return { organizationId: d.organizationId, tickAt: d.tickAt };
}

/**
 * The instant the evaluation windows end at. A tick that is on time (at most RULE_LATENESS_S behind the clock, and not in the future) is
 * evaluated AT the tick, which makes a redelivery deterministic. A later tick is never replayed: it is evaluated with the CURRENT time.
 */
export function effectiveEvalTime(tickAtMs: number, nowMs: number): number {
  const lateness = nowMs - tickAtMs;
  return lateness >= 0 && lateness <= RULE_LATENESS_S * 1000 ? tickAtMs : nowMs;
}

/** Dedup key of a scheduled firing: `{environment_id}:sched:{floor(tickEpoch / cooldown_seconds)}` (tickEpoch in seconds). */
export const scheduledDedupKey = (environmentId: string, evalAtMs: number, cooldownSeconds: number): string =>
  `${environmentId}:sched:${Math.floor(Math.floor(evalAtMs / 1000) / cooldownSeconds)}`;

export interface RuleStateView { state: 'ok' | 'firing'; consecutiveOk: number; lastFiredAt: Date | null; cooldownUntil: Date | null }
export const FRESH_STATE: RuleStateView = { state: 'ok', consecutiveOk: 0, lastFiredAt: null, cooldownUntil: null };

export interface Transition { next: RuleStateView; emit: 'fired' | 'signal' | null }

/**
 * State machine of one (rule, environment) for ONE verdict (a verdict exists only when the evaluator computed a value).
 *   ok + condition      -> firing, emit 'fired', cooldown starts
 *   firing + condition  -> consecutive_ok = 0; once cooldown_until has passed emit 'signal' and restart the cooldown
 *   firing + clear      -> consecutive_ok + 1; ok again only at HYSTERESIS_CLEAR_EVALUATIONS (cooldown history is dropped)
 *   ok + clear          -> unchanged
 */
export function transition(cur: RuleStateView, conditionHolds: boolean, evalAtMs: number, cooldownSeconds: number): Transition {
  const at = new Date(evalAtMs);
  const cooldownEnd = new Date(evalAtMs + cooldownSeconds * 1000);
  if (conditionHolds) {
    if (cur.state === 'ok') return { next: { state: 'firing', consecutiveOk: 0, lastFiredAt: at, cooldownUntil: cooldownEnd }, emit: 'fired' };
    const due = cur.cooldownUntil === null || cur.cooldownUntil.getTime() <= evalAtMs;
    if (due) return { next: { state: 'firing', consecutiveOk: 0, lastFiredAt: at, cooldownUntil: cooldownEnd }, emit: 'signal' };
    return { next: { ...cur, consecutiveOk: 0 }, emit: null };
  }
  if (cur.state === 'ok') return { next: { ...cur, consecutiveOk: 0 }, emit: null };
  const n = cur.consecutiveOk + 1;
  if (n >= HYSTERESIS_CLEAR_EVALUATIONS) return { next: { state: 'ok', consecutiveOk: 0, lastFiredAt: cur.lastFiredAt, cooldownUntil: null }, emit: null };
  return { next: { ...cur, consecutiveOk: n }, emit: null };
}
