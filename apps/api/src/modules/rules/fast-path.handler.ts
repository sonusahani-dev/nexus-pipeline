import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { withTenant, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { JOB_QUEUES, JobHandlerRegistry, PoisonError, type JobContext, type JobHandler } from '../platform/index.js';
import { dedupKey, minSeverityRank, parseFastPathPayload, severityRank, type FastPathPayload } from './fast-path.js';

interface Scope { projectId: string; environmentId: string; serviceId: string | null; subjectType: 'error_group' | 'deployment'; regressedAtMs?: number }
interface RuleRow { id: string; params: unknown; cooldown_seconds: number }

export interface FastPathResult { rulesMatched: number; firings: number; skipped?: 'not_regressed' }

/**
 * `rule-fast-path` consumer (plan A2.5, tasks 3.7). One tenant transaction per job: the subject is loaded UNDER the payload's tenant
 * context (not visible = PoisonError, so a payload naming tenant B with a group of tenant A dead-letters), scope (project, environment,
 * service) is derived from the subject ROW and never from the payload (deployment_failed: payload hints are validated against catalog
 * tables), matching rules fire at most once per dedup key (`rule_firings` UNIQUE), `rule_state` records firing + cooldown, and the
 * `process-rule-firing` job is enqueued in the same transaction. Redelivery re-runs the same statements and changes nothing.
 */
@Injectable()
export class RuleFastPathHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.ruleFastPath;

  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> { await this.run(data, ctx); }

  async run(data: unknown, ctx: JobContext): Promise<FastPathResult> {
    const p = parseFastPathPayload(data);
    return withTenant(ctx.db, p.organizationId, async (tx) => {
      const scope = p.kind === 'deployment_failed' ? await this.deploymentScope(tx, p) : await this.groupScope(tx, p);
      if (!scope) return { rulesMatched: 0, firings: 0, skipped: 'not_regressed' as const };
      const rules = await this.matchingRules(tx, p, scope);
      let firings = 0;
      for (const rule of rules) {
        if (p.kind === 'new_error_group' && !(await this.passesSeverity(tx, p.subjectId, rule.params))) continue;
        const key = dedupKey(p.kind, scope.environmentId, p.subjectId, scope.regressedAtMs);
        const firingId = uuidv7();
        const ins = await tx.execute(sql`INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, fired_at, observed_value, subject_type, subject_id, dedup_key, details)
          VALUES (${firingId}, ${p.organizationId}, ${rule.id}, ${scope.environmentId}, 'fired', now(), 1, ${scope.subjectType}, ${p.subjectId}, ${key}, ${JSON.stringify({ trigger: p.kind, occurred_at: p.occurredAt })}::jsonb)
          ON CONFLICT (organization_id, rule_id, dedup_key) DO NOTHING RETURNING id`);
        if (ins.rows.length === 0) continue; // already fired for this subject (redelivery or duplicate job)
        await tx.execute(sql`INSERT INTO rule_state (organization_id, rule_id, environment_id, state, last_fired_at, cooldown_until)
          VALUES (${p.organizationId}, ${rule.id}, ${scope.environmentId}, 'firing', now(), now() + make_interval(secs => ${rule.cooldown_seconds}))
          ON CONFLICT (organization_id, rule_id, environment_id) DO UPDATE SET state = 'firing', last_fired_at = now(), cooldown_until = EXCLUDED.cooldown_until`);
        await ctx.sender.send(tx, JOB_QUEUES.processRuleFiring, { organizationId: p.organizationId, firingId });
        firings++;
      }
      return { rulesMatched: rules.length, firings };
    });
  }

  /** Scope of an error-group subject, read from the row under tenant RLS. Returns null for a regression job whose group carries no regression cycle. */
  private async groupScope(tx: TenantTx, p: FastPathPayload): Promise<Scope | null> {
    const r = await tx.execute(sql`SELECT project_id, environment_id, service_id, regressed_at FROM error_groups WHERE id = ${p.subjectId} AND organization_id = ${p.organizationId}`);
    const g = r.rows[0] as { project_id: string; environment_id: string; service_id: string; regressed_at: Date | string | null } | undefined;
    if (!g) throw new PoisonError('rule-fast-path: subject error group is not visible under the tenant context');
    const base = { projectId: g.project_id, environmentId: g.environment_id, serviceId: g.service_id, subjectType: 'error_group' as const };
    if (p.kind !== 'error_regression') return base;
    if (g.regressed_at === null) return null;
    return { ...base, regressedAtMs: new Date(g.regressed_at).getTime() };
  }

  /** deployment_failed: the payload carries hints; they are valid only if the environment belongs to the project and the service to the project, under RLS. */
  private async deploymentScope(tx: TenantTx, p: Extract<FastPathPayload, { kind: 'deployment_failed' }>): Promise<Scope> {
    const env = await tx.execute(sql`SELECT 1 FROM environments WHERE id = ${p.environmentId} AND project_id = ${p.projectId} AND organization_id = ${p.organizationId}`);
    if (env.rows.length === 0) throw new PoisonError('rule-fast-path: environment hint does not belong to the project under the tenant context');
    if (p.serviceId) {
      const svc = await tx.execute(sql`SELECT 1 FROM services WHERE id = ${p.serviceId} AND project_id = ${p.projectId} AND organization_id = ${p.organizationId}`);
      if (svc.rows.length === 0) throw new PoisonError('rule-fast-path: service hint does not belong to the project under the tenant context');
    }
    return { projectId: p.projectId, environmentId: p.environmentId, serviceId: p.serviceId ?? null, subjectType: 'deployment' };
  }

  /** Enabled, non-deleted rules of the project for this kind, service filter (null = all services) and environment targeting (no rows = all environments; FD-1). */
  private async matchingRules(tx: TenantTx, p: FastPathPayload, s: Scope): Promise<RuleRow[]> {
    const r = await tx.execute(sql`SELECT r.id, r.params, r.cooldown_seconds FROM rules r
      WHERE r.organization_id = ${p.organizationId} AND r.project_id = ${s.projectId} AND r.condition_type = ${p.kind}
        AND r.enabled AND r.deleted_at IS NULL
        AND (r.service_id IS NULL OR r.service_id = ${s.serviceId})
        AND (NOT EXISTS (SELECT 1 FROM rule_environments re WHERE re.organization_id = r.organization_id AND re.rule_id = r.id)
             OR EXISTS (SELECT 1 FROM rule_environments re WHERE re.organization_id = r.organization_id AND re.rule_id = r.id AND re.environment_id = ${s.environmentId}))
      ORDER BY r.id`);
    return r.rows as unknown as RuleRow[];
  }

  /** `params.min_severity` of new_error_group: some recent event of the group must reach the threshold. */
  private async passesSeverity(tx: TenantTx, groupId: string, params: unknown): Promise<boolean> {
    const min = minSeverityRank(params);
    if (min === null) return true;
    const r = await tx.execute(sql`SELECT DISTINCT severity FROM (SELECT severity FROM error_events WHERE group_id = ${groupId} ORDER BY occurred_at DESC LIMIT 50) e`);
    return (r.rows as Array<{ severity: string }>).some((x) => severityRank(x.severity) >= min);
  }
}
