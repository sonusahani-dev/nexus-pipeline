import { Inject, Injectable, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { withTenant, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { CLOCK, JOB_QUEUES, JobHandlerRegistry, systemClock, type Clock, type JobContext, type JobHandler, type JobSender } from '../../platform/index.js';
import { EVALUATORS, type EvalResult, type EvaluableRule } from '../evaluators/index.js';
import { FRESH_STATE, effectiveEvalTime, parseEvaluateRulesPayload, scheduledDedupKey, transition, type RuleStateView } from './schedule.js';

export const EVALUATE_LIMITS = {
  /** (rule x environment) pairs examined per job; the rest stays due and is taken by the next job. */
  maxPairs: 500,
  /** Wall-clock budget of one job's evaluation loop (a rule that started still finishes, bounded by the 5 s statement timeout). */
  maxMs: 20_000,
} as const;

export interface EvaluateRulesOptions { maxPairs?: number; maxMs?: number }
export interface EvaluateRulesResult {
  evaluated: number; fired: number; signals: number; skippedNoVerdict: number; failedRules: number; pairs: number; truncated: boolean;
}

interface Candidate {
  rule_id: string; project_id: string; service_id: string | null; condition_type: string; params: Record<string, unknown>; window_seconds: number;
  eval_interval_seconds: number; cooldown_seconds: number; environment_id: string;
}
interface LockedState { state: 'ok' | 'firing'; consecutive_ok: number; last_fired_at: Date | string | null; cooldown_until: Date | string | null; stale: boolean; due: boolean }

const toDate = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

/** Scheduled condition types (fast-path types have no interval and never appear here). */
const SCHEDULED_TYPES = ['error_count_threshold', 'metric_threshold'] as const;

/**
 * `evaluate-rules` consumer (plan A2.5, task 3.16). One tenant transaction per job; the payload organization only SELECTS the tenant, every
 * rule, environment and state row is read under its RLS context (a tenant with no visible rules is a no-op, not poison). Per (rule, environment):
 * `rule_state` is created if missing and locked FOR UPDATE (so concurrent workers serialize and the loser re-checks "due" on the committed
 * state), the pure evaluator computes a verdict over `[evalAt - window, evalAt)`, the hysteresis machine decides, and the firing row
 * (`ON CONFLICT DO NOTHING` on the dedup key), the state update and the `process-rule-firing` job are written in the SAME transaction.
 * `evalAt` is the tick (deterministic redelivery), or the current time for a tick later than RULE_LATENESS_S: past windows are never replayed.
 */
@Injectable()
export class EvaluateRulesHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.evaluateRules;
  private readonly clock: Clock;

  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Optional() @Inject(CLOCK) clock?: Clock) {
    this.clock = clock ?? systemClock;
    registry.register(this);
  }

  async handle(data: unknown, ctx: JobContext): Promise<void> { await this.run(data, ctx); }

  run(data: unknown, ctx: JobContext, opts: EvaluateRulesOptions = {}): Promise<EvaluateRulesResult> {
    return evaluateRules(ctx.db, ctx.sender, ctx.log, data, this.clock.now(), opts);
  }
}

export async function evaluateRules(
  db: Db, sender: JobSender, log: { warn(m: string): void }, data: unknown, nowMs: number, opts: EvaluateRulesOptions = {},
): Promise<EvaluateRulesResult> {
  const p = parseEvaluateRulesPayload(data);
  const evalAtMs = effectiveEvalTime(Date.parse(p.tickAt), nowMs);
  const maxPairs = opts.maxPairs ?? EVALUATE_LIMITS.maxPairs;
  const maxMs = opts.maxMs ?? EVALUATE_LIMITS.maxMs;
  const res: EvaluateRulesResult = { evaluated: 0, fired: 0, signals: 0, skippedNoVerdict: 0, failedRules: 0, pairs: 0, truncated: false };

  return withTenant(db, p.organizationId, async (tx) => {
    // The worker role cannot read `organizations` (its policy needs membership): a deleted organization is excluded by list_rule_tenants (never swept) and by the
    // deletion participant, which disables every rule (the query below only sees enabled rules).
    const evalIso = new Date(evalAtMs).toISOString();
    const cands = (await tx.execute(sql`SELECT r.id AS rule_id, r.project_id, r.service_id, r.condition_type, r.params, r.window_seconds, r.eval_interval_seconds, r.cooldown_seconds, e.id AS environment_id
      FROM rules r
      JOIN environments e ON e.organization_id = r.organization_id AND e.project_id = r.project_id
      LEFT JOIN rule_state s ON s.organization_id = r.organization_id AND s.rule_id = r.id AND s.environment_id = e.id
      WHERE r.organization_id = ${p.organizationId} AND r.enabled AND r.deleted_at IS NULL AND r.eval_interval_seconds IS NOT NULL
        AND r.condition_type IN (${sql.join(SCHEDULED_TYPES.map((t) => sql`${t}`), sql`, `)})
        AND r.updated_at <= ${evalIso}::timestamptz
        AND (NOT EXISTS (SELECT 1 FROM rule_environments re WHERE re.organization_id = r.organization_id AND re.rule_id = r.id)
             OR EXISTS (SELECT 1 FROM rule_environments re WHERE re.organization_id = r.organization_id AND re.rule_id = r.id AND re.environment_id = e.id))
        AND (s.last_evaluated_at IS NULL OR s.last_evaluated_at < r.updated_at
             OR s.last_evaluated_at + make_interval(secs => r.eval_interval_seconds) <= ${evalIso}::timestamptz)
      ORDER BY r.id, e.id
      LIMIT ${maxPairs + 1}`)).rows as unknown as Candidate[];
    if (cands.length > maxPairs) { cands.length = maxPairs; res.truncated = true; }
    res.pairs = cands.length;

    const byRule = new Map<string, Candidate[]>();
    for (const c of cands) {
      const list = byRule.get(c.rule_id);
      if (list) list.push(c); else byRule.set(c.rule_id, [c]);
    }

    const started = performance.now();
    for (const [ruleId, pairs] of byRule) {
      if (performance.now() - started > maxMs) { res.truncated = true; break; }
      const first = pairs[0]!;
      // Lock every (rule, environment) state row in a fixed order (environment id ascending, as the candidates are ordered) before evaluating:
      // concurrent workers serialize here and the loser re-reads the committed state.
      const locked = new Map<string, LockedState>();
      for (const c of pairs) {
        await tx.execute(sql`INSERT INTO rule_state (organization_id, rule_id, environment_id) VALUES (${p.organizationId}, ${ruleId}, ${c.environment_id}) ON CONFLICT (organization_id, rule_id, environment_id) DO NOTHING`);
        const row = (await tx.execute(sql`SELECT s.state, s.consecutive_ok, s.last_fired_at, s.cooldown_until,
            (s.last_evaluated_at IS NOT NULL AND s.last_evaluated_at < r.updated_at) AS stale,
            (s.last_evaluated_at IS NULL OR s.last_evaluated_at < r.updated_at OR s.last_evaluated_at + make_interval(secs => r.eval_interval_seconds) <= ${evalIso}::timestamptz) AS due
          FROM rule_state s JOIN rules r ON r.organization_id = s.organization_id AND r.id = s.rule_id
          WHERE s.organization_id = ${p.organizationId} AND s.rule_id = ${ruleId} AND s.environment_id = ${c.environment_id}
          FOR UPDATE OF s`)).rows[0] as unknown as LockedState | undefined;
        if (row?.due) locked.set(c.environment_id, row);
      }
      if (locked.size === 0) continue; // another worker evaluated these pairs between our read and our lock
      const envIds = [...locked.keys()].sort();

      const evaluator = EVALUATORS[first.condition_type];
      const evaluable: EvaluableRule = { organizationId: p.organizationId, projectId: first.project_id, serviceId: first.service_id, conditionType: first.condition_type, params: first.params, windowSeconds: first.window_seconds };
      let results: EvalResult[];
      try {
        // A savepoint isolates an evaluator failure (bad data, statement timeout): the transaction stays usable for the other rules.
        results = await tx.transaction(async (sp) => {
          if (!evaluator) throw new Error('unknown condition type');
          return evaluator(sp, evaluable, envIds, new Date(evalAtMs));
        });
      } catch {
        res.failedRules++;
        log.warn(`evaluate-rules: evaluation failed for rule ${ruleId}`); // the rule id only: no params, no error text
        continue;
      }

      const byEnv = new Map(results.map((r) => [r.environmentId, r]));
      for (const envId of envIds) {
        const r = byEnv.get(envId);
        if (!r) continue;
        await applyVerdict(tx, sender, p.organizationId, first, envId, r, locked.get(envId)!, evalAtMs, res);
      }
    }
    return res;
  });
}

async function applyVerdict(
  tx: TenantTx, sender: JobSender, orgId: string, rule: Candidate, envId: string, r: EvalResult, locked: LockedState, evalAtMs: number, res: EvaluateRulesResult,
): Promise<void> {
  // State older than the rule definition is dead: restart from ok (the API role may also have deleted the row, in which case it was created fresh).
  const cur: RuleStateView = locked.stale ? FRESH_STATE : { state: locked.state, consecutiveOk: locked.consecutive_ok, lastFiredAt: toDate(locked.last_fired_at), cooldownUntil: toDate(locked.cooldown_until) };
  const evalAt = new Date(evalAtMs);
  res.evaluated++;

  if (r.reason) {
    // No verdict (no data, too few points): state stays exactly as it was; only the evaluation time moves (and a stale state is reset).
    res.skippedNoVerdict++;
    await writeState(tx, orgId, rule.rule_id, envId, cur, evalAt, null);
    return;
  }

  const t = transition(cur, r.wouldFire, evalAtMs, rule.cooldown_seconds);
  let next = t.next;
  if (t.emit) {
    const key = scheduledDedupKey(envId, evalAtMs, rule.cooldown_seconds);
    const firingId = uuidv7();
    const ins = await tx.execute(sql`INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, fired_at, window_start, window_end, observed_value, dedup_key, details)
      VALUES (${firingId}, ${orgId}, ${rule.rule_id}, ${envId}, ${t.emit}, ${evalAt.toISOString()}::timestamptz, ${r.windowStart.toISOString()}::timestamptz, ${r.windowEnd.toISOString()}::timestamptz, ${r.observedValue}, ${key},
        ${JSON.stringify({ trigger: 'scheduled', condition_type: rule.condition_type, sample_group_ids: r.sampleGroupIds })}::jsonb)
      ON CONFLICT (organization_id, rule_id, dedup_key) DO NOTHING RETURNING id`);
    if (ins.rows.length > 0) {
      await sender.send(tx, JOB_QUEUES.processRuleFiring, { organizationId: orgId, firingId });
      if (t.emit === 'fired') res.fired++; else res.signals++;
    } else {
      // The bucket already holds a firing (a flap inside one cooldown bucket): suppressed. The next signal is due in the next bucket.
      const bucketEnd = (Math.floor(Math.floor(evalAtMs / 1000) / rule.cooldown_seconds) + 1) * rule.cooldown_seconds * 1000;
      next = { ...next, lastFiredAt: cur.lastFiredAt, cooldownUntil: new Date(bucketEnd) };
    }
  }
  await writeState(tx, orgId, rule.rule_id, envId, next, evalAt, r.observedValue);
}

async function writeState(tx: TenantTx, orgId: string, ruleId: string, envId: string, s: RuleStateView, evalAt: Date, lastValue: number | null): Promise<void> {
  await tx.execute(sql`UPDATE rule_state SET state = ${s.state}, consecutive_ok = ${s.consecutiveOk}, last_evaluated_at = ${evalAt.toISOString()}::timestamptz,
      last_fired_at = ${s.lastFiredAt ? s.lastFiredAt.toISOString() : null}::timestamptz, cooldown_until = ${s.cooldownUntil ? s.cooldownUntil.toISOString() : null}::timestamptz,
      last_value = COALESCE(${lastValue}::double precision, last_value)
    WHERE organization_id = ${orgId} AND rule_id = ${ruleId} AND environment_id = ${envId}`);
}
