import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import {
  CORRELATION_WINDOW_S, OPEN_INCIDENT_STATUSES, REOPEN_ELIGIBLE_RESOLUTIONS, REOPEN_WINDOW_S, correlationKey, isSeverity, maxSeverity, severityRank, uuidv7,
  type CorrelationScope, type Severity,
} from '@nexus/shared';
import { PoisonError, recordAudit, type JobSender } from '../platform/index.js';
import { appendEvent, enqueueDomainEvent, enqueueRuleNotify, nextIncidentNumber, statusColumns, type Tx } from './incident-core.js';
import { attachSubject } from './correlation/attach-subject.js';
import { correlateGroup, type Subject } from './correlation/correlator.js';
import type { Decision } from './correlation/decide.js';

/**
 * The incident engine (plan A1.6, task 3.9): consumes `process-rule-firing`. One tenant transaction per job. The payload's organization id only
 * SELECTS the tenant; the firing, its rule, the subject and every id used afterwards are read from rows visible under that tenant's RLS, never
 * from the payload (a row that is not visible is a PoisonError: dead-letter on the first failure, no retry, no cross-tenant search).
 *
 * Concurrency: a per-(project, environment) transaction-level advisory lock is taken FIRST (before any row lock), which serializes the
 * create / attach / reopen decision. Idempotency layers: firing.incident_id check (re-read under the lock) -> incidents_origin_uq (a second
 * creation for the same firing resolves to attach) -> incident_events dedup key `firing:{id}` -> unique incident_links. Every layer is monotone,
 * so any replay is harmless and produces no second incident, event, link or job.
 */

export type EngineOutcome = 'noop' | 'no_incident' | 'created' | 'attached' | 'reopened';
export interface EngineResult { outcome: EngineOutcome; incidentId: string | null }

interface Payload { organizationId: string; firingId: string }

export function parseRuleFiringPayload(data: unknown): Payload {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new PoisonError('process-rule-firing: payload is not an object');
  const d = data as Record<string, unknown>;
  if (!isUuid(d.organizationId)) throw new PoisonError('process-rule-firing: organizationId is not a UUID');
  if (!isUuid(d.firingId)) throw new PoisonError('process-rule-firing: firingId is not a UUID');
  return { organizationId: d.organizationId, firingId: d.firingId };
}

interface Actions { openIncident: boolean; notify: boolean }
function parseActions(raw: unknown): Actions {
  const a = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  // open_incident must be explicitly true; `notify` present as an object means "send a rule notification".
  return { openIncident: a.open_incident === true, notify: typeof a.notify === 'object' && a.notify !== null };
}

type IncidentRow = typeof schema.incidents.$inferSelect;
const OPEN = [...OPEN_INCIDENT_STATUSES];

export async function processRuleFiring(db: Db, sender: JobSender, data: unknown, now: Date = new Date()): Promise<EngineResult> {
  const p = parseRuleFiringPayload(data);
  return withTenant(db, p.organizationId, async (tx) => {
    const org = p.organizationId;
    const [firing] = await tx.select().from(schema.ruleFirings).where(and(eq(schema.ruleFirings.organizationId, org), eq(schema.ruleFirings.id, p.firingId)));
    if (!firing) throw new PoisonError('process-rule-firing: firing is not visible under the tenant context');
    if (firing.incidentId) return { outcome: 'noop' as const, incidentId: firing.incidentId }; // redelivery after commit
    const [rule] = await tx.select().from(schema.rules).where(and(eq(schema.rules.organizationId, org), eq(schema.rules.id, firing.ruleId)));
    if (!rule) throw new PoisonError('process-rule-firing: rule is not visible under the tenant context');
    if (!isSeverity(rule.severity)) throw new PoisonError('process-rule-firing: rule carries an unknown severity');
    const actions = parseActions(rule.actions);
    const ruleSeverity: Severity = rule.severity;

    if (!actions.openIncident) {
      // Firing is recorded, no incident (plan step 2). Redelivery is bounded by the singleton key; B also dedups on firingId.
      if (actions.notify) await enqueueRuleNotify(sender, tx, { organizationId: org, firingId: firing.id, ruleId: rule.id, incidentId: null, suppressed: false });
      return { outcome: 'no_incident' as const, incidentId: null };
    }

    // Defence: the firing's environment must belong to the rule's project (the schema alone does not tie them).
    const [env] = await tx.select({ projectId: schema.environments.projectId }).from(schema.environments).where(and(eq(schema.environments.organizationId, org), eq(schema.environments.id, firing.environmentId)));
    if (!env || env.projectId !== rule.projectId) throw new PoisonError('process-rule-firing: firing environment does not belong to the rule project');

    // 1. Serialize the decision per (project, environment). Acquired before any row lock, so there is no lock-order cycle.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inc:${org}:${rule.projectId}:${firing.environmentId}`}, 0))`);
    const [fresh] = await tx.select({ incidentId: schema.ruleFirings.incidentId }).from(schema.ruleFirings).where(and(eq(schema.ruleFirings.organizationId, org), eq(schema.ruleFirings.id, firing.id)));
    if (fresh?.incidentId) return { outcome: 'noop' as const, incidentId: fresh.incidentId }; // a concurrent delivery of the same firing committed first

    // 2. Scope, derived from rows only: the subject group's service (when there is one), else the rule's service.
    let serviceId: string | null = rule.serviceId;
    let groupType: string | null = null;
    let subject: Subject | null = null; // the firing's error group, for A3 correlation (only when it lives in the rule's project and the firing's environment)
    if (firing.subjectType === 'error_group' && firing.subjectId) {
      const [g] = await tx.select({ serviceId: schema.errorGroups.serviceId, type: schema.errorGroups.type, projectId: schema.errorGroups.projectId, environmentId: schema.errorGroups.environmentId }).from(schema.errorGroups).where(and(eq(schema.errorGroups.organizationId, org), eq(schema.errorGroups.id, firing.subjectId)));
      if (g) {
        serviceId = g.serviceId; groupType = g.type;
        if (g.projectId === rule.projectId && g.environmentId === firing.environmentId) subject = { id: firing.subjectId, organizationId: org, projectId: g.projectId, environmentId: g.environmentId, serviceId: g.serviceId };
      }
    }
    const scope = (['rule', 'service', 'project'] as const).includes(rule.correlationScope as CorrelationScope) ? (rule.correlationScope as CorrelationScope) : 'service';
    const value = scope === 'rule' ? rule.id : scope === 'service' ? (serviceId ?? 'none') : rule.projectId;
    const key = correlationKey(rule.projectId, firing.environmentId, scope, value);
    const incidentServiceId = scope === 'project' ? null : serviceId;
    const origin = `${rule.id}:${firing.dedupKey}`; // rule id prefix: two rules may share a firing dedup key shape

    const evidence = {
      rule_id: rule.id, rule_name: rule.name, firing_id: firing.id, condition_type: rule.conditionType, observed_value: firing.observedValue,
      window_start: firing.windowStart?.toISOString() ?? null, window_end: firing.windowEnd?.toISOString() ?? null, dedup_key: firing.dedupKey,
    };

    // 3. Decision order (first match wins). A3 trace/dependency correlation (step c of the plan) is task 3.11.
    const windowStart = new Date(now.getTime() - CORRELATION_WINDOW_S * 1000);
    const [open] = await tx.select().from(schema.incidents)
      .where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.correlationKey, key), inArray(schema.incidents.status, OPEN), gt(schema.incidents.lastSignalAt, windowStart)))
      .orderBy(desc(schema.incidents.lastSignalAt)).limit(1).for('update');
    let result: EngineResult;
    if (open) {
      result = await signal(tx, sender, { org, inc: open, mode: 'attach', rule, firing, ruleSeverity, actions, evidence, now });
    } else {
      const reopenFrom = new Date(now.getTime() - REOPEN_WINDOW_S * 1000);
      const [resolved] = await tx.select().from(schema.incidents)
        .where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.correlationKey, key), eq(schema.incidents.status, 'resolved'),
          inArray(schema.incidents.resolutionType, [...REOPEN_ELIGIBLE_RESOLUTIONS]), gt(schema.incidents.resolvedAt, reopenFrom)))
        .orderBy(desc(schema.incidents.resolvedAt)).limit(1).for('update');
      // Plan step c (task 3.11): same trace, then one-hop dependency. A group that is already active in another open incident is NOT moved: attachSubject
      // keeps it there (invariant) and this firing links only itself to the incident chosen here.
      let correlated: { inc: IncidentRow; decision: Decision } | null = null;
      if (!resolved && subject) {
        const decision = await correlateGroup(tx, subject, now);
        const targetId = decision?.incidentId;
        if (decision && targetId) {
          const [row] = await tx.select().from(schema.incidents).where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.id, targetId))).for('update');
          if (row) correlated = { inc: row, decision };
        }
      }
      if (resolved) {
        result = await signal(tx, sender, { org, inc: resolved, mode: 'reopen', rule, firing, ruleSeverity, actions, evidence, now });
      } else if (correlated) {
        result = await signal(tx, sender, { org, inc: correlated.inc, mode: 'attach', rule, firing, ruleSeverity, actions, evidence, now, decision: correlated.decision });
      } else {
        const id = uuidv7();
        const number = await nextIncidentNumber(tx, org);
        const title = `${rule.name}${groupType ? `: ${groupType}` : ''}`.slice(0, 200);
        const inserted = await tx.insert(schema.incidents).values({
          id, organizationId: org, projectId: rule.projectId, environmentId: firing.environmentId, serviceId: incidentServiceId, number, title, severity: ruleSeverity,
          createdByType: 'rule', createdById: rule.id, correlationKey: key, originDedupKey: origin, openedAt: now, firstSignalAt: now, lastSignalAt: now, updatedAt: now,
        }).onConflictDoNothing().returning({ id: schema.incidents.id });
        if (inserted.length === 0) {
          // incidents_origin_uq: this firing already created an incident (not linked yet): resolve to attach, never a second incident.
          const [existing] = await tx.select().from(schema.incidents).where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.originDedupKey, origin))).for('update');
          if (!existing) throw new Error('process-rule-firing: incident insert conflicted but no incident carries the origin key');
          result = await signal(tx, sender, { org, inc: existing, mode: 'attach', rule, firing, ruleSeverity, actions, evidence, now });
        } else {
          const ev = await appendEvent(tx, { organizationId: org, incidentId: id, kind: 'created', actorType: 'rule', actorId: rule.id, dedupKey: `firing:${firing.id}`,
            data: { rule_id: rule.id, rule_name: rule.name, firing_id: firing.id, correlation_key: key, number, severity: ruleSeverity } });
          await recordAudit(tx, { organizationId: org, actorType: 'system', action: 'incident.created', targetType: 'incident', targetId: id, data: { number, rule_id: rule.id, firing_id: firing.id, severity: ruleSeverity } });
          await enqueueDomainEvent(sender, tx, { organizationId: org, incidentId: id, eventId: ev.id, kind: 'created', suppressed: false });
          await link(tx, org, id, rule, firing, evidence);
          if (actions.notify) await enqueueRuleNotify(sender, tx, { organizationId: org, firingId: firing.id, ruleId: rule.id, incidentId: id, suppressed: false });
          result = { outcome: 'created', incidentId: id };
        }
      }
    }

    await tx.update(schema.ruleFirings).set({ incidentId: result.incidentId }).where(and(eq(schema.ruleFirings.organizationId, org), eq(schema.ruleFirings.id, firing.id)));
    return result;
  });
}

interface SignalArgs {
  org: string; inc: IncidentRow; mode: 'attach' | 'reopen';
  rule: typeof schema.rules.$inferSelect; firing: typeof schema.ruleFirings.$inferSelect; ruleSeverity: Severity; actions: Actions; evidence: Record<string, unknown>; now: Date;
  /** A3 decision that chose this incident (same trace / dependency): the subject link carries ITS reason and evidence instead of rule_fired. */
  decision?: Decision | null;
}

/** Attaches the firing to an open incident, or reopens a recently resolved one. Severity is escalate-only. */
async function signal(tx: Tx, sender: JobSender, a: SignalArgs): Promise<EngineResult> {
  const { org, inc, rule, firing, now } = a;
  const suppressed = !!inc.suppressedUntil && inc.suppressedUntil.getTime() > now.getTime();
  const escalated = severityRank(a.ruleSeverity) > severityRank(inc.severity as Severity);
  const newSeverity = maxSeverity(inc.severity as Severity, a.ruleSeverity);

  const primary = a.mode === 'reopen'
    ? await appendEvent(tx, { organizationId: org, incidentId: inc.id, kind: 'reopened', actorType: 'rule', actorId: rule.id, dedupKey: `firing:${firing.id}`,
      data: { by: 'rule', rule_id: rule.id, rule_name: rule.name, firing_id: firing.id, previous: { resolved_at: inc.resolvedAt?.toISOString() ?? null, resolution_type: inc.resolutionType, resolution_note: inc.resolutionNote } } })
    : await appendEvent(tx, { organizationId: org, incidentId: inc.id, kind: 'signal_recorded', actorType: 'rule', actorId: rule.id, dedupKey: `firing:${firing.id}`,
      data: { rule_id: rule.id, rule_name: rule.name, firing_id: firing.id, observed_value: firing.observedValue } });

  if (primary.inserted) {
    const cols: Record<string, unknown> = a.mode === 'reopen' ? statusColumns('resolved', { to: 'investigating' }, now) : {};
    await tx.update(schema.incidents).set({
      ...cols, lastSignalAt: sql`greatest(${schema.incidents.lastSignalAt}, ${now})`, severity: newSeverity, updatedAt: now, version: sql`${schema.incidents.version} + 1`,
    }).where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.id, inc.id)));
    if (a.mode === 'reopen') {
      await recordAudit(tx, { organizationId: org, actorType: 'system', action: 'incident.status_changed', targetType: 'incident', targetId: inc.id, data: { from: 'resolved', to: 'investigating', reopened: true, rule_id: rule.id, firing_id: firing.id } });
      await enqueueDomainEvent(sender, tx, { organizationId: org, incidentId: inc.id, eventId: primary.id, kind: 'reopened', suppressed });
    }
    if (escalated) {
      const sev = await appendEvent(tx, { organizationId: org, incidentId: inc.id, kind: 'severity_changed', actorType: 'rule', actorId: rule.id, dedupKey: `firing:${firing.id}:sev`,
        data: { by: 'rule', from: inc.severity, to: newSeverity, rule_id: rule.id, firing_id: firing.id } });
      if (sev.inserted) {
        await recordAudit(tx, { organizationId: org, actorType: 'system', action: 'incident.severity_changed', targetType: 'incident', targetId: inc.id, data: { from: inc.severity, to: newSeverity, by: 'rule', rule_id: rule.id } });
        await enqueueDomainEvent(sender, tx, { organizationId: org, incidentId: inc.id, eventId: sev.id, kind: 'severity_changed', data: { from: inc.severity, to: newSeverity }, suppressed });
      }
    }
  }
  await link(tx, org, inc.id, rule, firing, a.evidence, a.decision ?? null);
  if (a.actions.notify) await enqueueRuleNotify(sender, tx, { organizationId: org, firingId: firing.id, ruleId: rule.id, incidentId: inc.id, suppressed });
  return { outcome: a.mode === 'reopen' ? 'reopened' : 'attached', incidentId: inc.id };
}

/**
 * Links the firing and (when there is one) its subject. The firing link is ON CONFLICT DO NOTHING (replays are harmless). An error-group subject goes
 * through A3 `attachSubject`: the same idempotent unique link, a removed link (tombstone) is never re-attached, and a group that is already active in
 * ANOTHER open incident is not linked a second time (invariant: one active link per group per non-resolved incident).
 */
async function link(tx: Tx, org: string, incidentId: string, rule: typeof schema.rules.$inferSelect, firing: typeof schema.ruleFirings.$inferSelect, evidence: Record<string, unknown>, decision: Decision | null = null): Promise<void> {
  const base = { organizationId: org, incidentId, reason: 'rule_fired', correlator: 'rule', correlatorVersion: 1, evidence, addedByType: 'rule', addedById: rule.id };
  await tx.insert(schema.incidentLinks).values({ id: uuidv7(), kind: 'rule_firing', refId: firing.id, ...base }).onConflictDoNothing();
  if (!firing.subjectType || !firing.subjectId) return;
  if (firing.subjectType === 'error_group') {
    const target = { id: incidentId, organizationId: org, projectId: rule.projectId, environmentId: firing.environmentId };
    if (decision) await attachSubject(tx, target, { kind: 'error_group', id: firing.subjectId }, decision.reason, decision.evidence as unknown as Record<string, unknown>, { correlator: decision.correlator, addedByType: 'system' });
    else await attachSubject(tx, target, { kind: 'error_group', id: firing.subjectId }, 'rule_fired', evidence, { correlator: 'rule', addedByType: 'rule', addedById: rule.id });
    return;
  }
  await tx.insert(schema.incidentLinks).values({ id: uuidv7(), kind: firing.subjectType, refId: firing.subjectId, ...base }).onConflictDoNothing();
}
