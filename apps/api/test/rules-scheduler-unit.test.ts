// Task 3.16: pure parts of the scheduled evaluator (no database): state machine, tick arithmetic, dedup keys, payload validation, comparison operators.
import { describe, expect, it } from 'vitest';
import { RULE_LATENESS_S, uuidv7 } from '@nexus/shared';
import { FRESH_STATE, HYSTERESIS_CLEAR_EVALUATIONS, effectiveEvalTime, floorTick, parseEvaluateRulesPayload, scheduledDedupKey, transition, type RuleStateView } from '../src/modules/rules/scheduler/schedule.js';
import { compareMetric } from '../src/modules/rules/evaluators/index.js';
import { PoisonError } from '../src/modules/platform/poison.js';

const T = 1_700_000_100_000;
const firing = (over: Partial<RuleStateView> = {}): RuleStateView => ({ state: 'firing', consecutiveOk: 0, lastFiredAt: new Date(T), cooldownUntil: new Date(T + 300_000), ...over });

describe('tick arithmetic', () => {
  it('floorTick floors to the 30 s grid', () => {
    expect(floorTick(T + 29_999)).toBe(floorTick(T));
    expect(floorTick(floorTick(T) + 30_000)).toBe(floorTick(T) + 30_000);
    expect(floorTick(T) % 30_000).toBe(0);
  });
  it('a tick at most RULE_LATENESS_S behind the clock is evaluated at the tick; later, or in the future, at the current time', () => {
    expect(effectiveEvalTime(T, T)).toBe(T);
    expect(effectiveEvalTime(T, T + RULE_LATENESS_S * 1000)).toBe(T);
    expect(effectiveEvalTime(T, T + RULE_LATENESS_S * 1000 + 1)).toBe(T + RULE_LATENESS_S * 1000 + 1);
    expect(effectiveEvalTime(T + 5000, T)).toBe(T);
  });
  it('dedup key is {environment}:sched:{floor(tickEpochSeconds / cooldown)}', () => {
    const env = uuidv7();
    expect(scheduledDedupKey(env, 600_000, 300)).toBe(`${env}:sched:2`);
    expect(scheduledDedupKey(env, 899_999, 300)).toBe(`${env}:sched:2`);
    expect(scheduledDedupKey(env, 900_000, 300)).toBe(`${env}:sched:3`);
    expect(scheduledDedupKey(uuidv7(), 600_000, 300)).not.toBe(scheduledDedupKey(env, 600_000, 300));
  });
});

describe('state machine', () => {
  it('ok + condition -> firing with a fired emission and the cooldown started', () => {
    const t = transition(FRESH_STATE, true, T, 300);
    expect(t.emit).toBe('fired');
    expect(t.next).toEqual({ state: 'firing', consecutiveOk: 0, lastFiredAt: new Date(T), cooldownUntil: new Date(T + 300_000) });
  });
  it('ok + clear changes nothing', () => {
    expect(transition(FRESH_STATE, false, T, 300)).toEqual({ next: FRESH_STATE, emit: null });
  });
  it('firing + condition inside the cooldown emits nothing and resets consecutive_ok; at cooldown_until it emits a signal and restarts the cooldown', () => {
    expect(transition(firing({ consecutiveOk: 1 }), true, T + 299_999, 300)).toEqual({ next: firing({ consecutiveOk: 0 }), emit: null });
    const s = transition(firing(), true, T + 300_000, 300);
    expect(s.emit).toBe('signal');
    expect(s.next.cooldownUntil).toEqual(new Date(T + 600_000));
    expect(s.next.lastFiredAt).toEqual(new Date(T + 300_000));
  });
  it('firing + clear counts consecutive_ok and returns to ok exactly at the hysteresis count', () => {
    expect(HYSTERESIS_CLEAR_EVALUATIONS).toBe(2);
    const one = transition(firing(), false, T + 30_000, 300);
    expect(one).toEqual({ next: firing({ consecutiveOk: 1 }), emit: null });
    const two = transition(one.next, false, T + 60_000, 300);
    expect(two.emit).toBeNull();
    expect(two.next.state).toBe('ok');
    expect(two.next.consecutiveOk).toBe(0);
    expect(two.next.cooldownUntil).toBeNull();
  });
  it('a condition between two clear evaluations resets the count', () => {
    const one = transition(firing(), false, T + 30_000, 300).next;
    const back = transition(one, true, T + 60_000, 300).next;
    expect(back.consecutiveOk).toBe(0);
    expect(transition(back, false, T + 90_000, 300).next.state).toBe('firing');
  });
});

describe('payload validation', () => {
  const org = uuidv7();
  it('accepts the canonical payload', () => {
    expect(parseEvaluateRulesPayload({ organizationId: org, tickAt: new Date(T).toISOString() })).toEqual({ organizationId: org, tickAt: new Date(T).toISOString() });
  });
  it.each([null, undefined, 5, 'x', [], {}, { organizationId: org }, { tickAt: new Date(T).toISOString() }, { organizationId: 'nope', tickAt: new Date(T).toISOString() },
    { organizationId: org, tickAt: 'not a date' }, { organizationId: org, tickAt: 12345 }, { organizationId: org.toUpperCase().slice(0, 30), tickAt: new Date(T).toISOString() }])('rejects %j with a PoisonError', (bad) => {
    expect(() => parseEvaluateRulesPayload(bad)).toThrow(PoisonError);
  });
});

describe('metric comparison operators are exact at equality', () => {
  it.each([
    ['gt', 5, 5, false], ['gt', 5.000001, 5, true], ['gt', 4.999999, 5, false],
    ['gte', 5, 5, true], ['gte', 4.999999, 5, false], ['gte', 5.000001, 5, true],
    ['lt', 5, 5, false], ['lt', 4.999999, 5, true], ['lt', 5.000001, 5, false],
    ['lte', 5, 5, true], ['lte', 5.000001, 5, false], ['lte', 4.999999, 5, true],
    ['bogus', 5, 5, false],
  ])('%s(%d, %d) = %s', (op, v, th, want) => { expect(compareMetric(op as string, v as number, th as number)).toBe(want); });
});
