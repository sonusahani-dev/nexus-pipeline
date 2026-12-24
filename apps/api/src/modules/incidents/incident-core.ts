import { sql } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import {
  NOTIFIABLE_INCIDENT_EVENT_KINDS, canTransition, severityRank, uuidv7,
  type IncidentDomainEventJob, type IncidentEventKind, type IncidentStatus, type RuleNotifyJob, type Severity,
} from '@nexus/shared';
import { JOB_QUEUES, type JobSender } from '../platform/index.js';

/**
 * In-transaction primitives shared by the incident engine (worker) and the lifecycle API. Everything here runs inside the CALLER's tenant
 * transaction, so the timeline row, the audit row and the queue jobs commit or roll back together.
 */

export type Tx = TenantTx;
export type ActorType = 'user' | 'rule' | 'system';

export interface NewEvent {
  organizationId: string;
  incidentId: string;
  kind: IncidentEventKind;
  actorType: ActorType;
  actorId?: string | null;
  data?: Record<string, unknown>;
  dedupKey?: string;
}

/**
 * Appends one timeline row. `occurred_at` is clock_timestamp() (microseconds, increasing inside one transaction) so events written by one
 * transaction keep their order. Returns `inserted:false` when the dedup key already exists (redelivery): the caller then skips its side effects.
 */
export async function appendEvent(tx: Tx, e: NewEvent): Promise<{ id: string; inserted: boolean }> {
  const id = uuidv7();
  const rows = await tx.insert(schema.incidentEvents).values({
    id, organizationId: e.organizationId, incidentId: e.incidentId, occurredAt: sql`clock_timestamp()` as unknown as Date,
    actorType: e.actorType, actorId: e.actorId ?? null, kind: e.kind, data: e.data ?? {}, dedupKey: e.dedupKey ?? null,
  }).onConflictDoNothing().returning({ id: schema.incidentEvents.id });
  return rows.length > 0 ? { id, inserted: true } : { id, inserted: false };
}

/** Plan A1.6: only these timeline kinds may become notifications; severity_changed only when escalated to critical or high, status_changed only when resolved. */
export function isNotifiable(kind: IncidentEventKind, data: Record<string, unknown> = {}): boolean {
  if (!(NOTIFIABLE_INCIDENT_EVENT_KINDS as readonly string[]).includes(kind)) return false;
  if (kind === 'severity_changed') {
    const from = data.from as Severity | undefined;
    const to = data.to as Severity | undefined;
    return !!to && !!from && (to === 'critical' || to === 'high') && severityRank(to) > severityRank(from);
  }
  if (kind === 'status_changed') return data.to === 'resolved';
  return true;
}

/** Enqueues `incident-domain-event` (A -> B contract) in the caller's transaction when the event kind is notifiable. `suppressed:true` is still enqueued (B records a muted delivery). */
export async function enqueueDomainEvent(
  sender: JobSender, tx: Tx, p: { organizationId: string; incidentId: string; eventId: string; kind: IncidentEventKind; data?: Record<string, unknown>; suppressed: boolean },
): Promise<boolean> {
  if (!isNotifiable(p.kind, p.data)) return false;
  const job: IncidentDomainEventJob = { organizationId: p.organizationId, incidentId: p.incidentId, incidentEventId: p.eventId, kind: p.kind, suppressed: p.suppressed };
  await sender.send(tx, JOB_QUEUES.incidentDomainEvent, job, { singletonKey: `ide:${p.eventId}`, singletonSeconds: 3600 });
  return true;
}

/** Enqueues `rule-notify` (A -> B contract). The caller decides whether the rule has a notify action. */
export async function enqueueRuleNotify(sender: JobSender, tx: Tx, job: RuleNotifyJob): Promise<void> {
  await sender.send(tx, JOB_QUEUES.ruleNotify, job, { singletonKey: `rn:${job.firingId}`, singletonSeconds: 3600 });
}

/** Next per-organization incident number. The counter row lock is held until commit: creation is serialized per organization for microseconds. */
export async function nextIncidentNumber(tx: Tx, organizationId: string): Promise<number> {
  const r = await tx.execute(sql`INSERT INTO incident_counters (organization_id, last_number) VALUES (${organizationId}, 1)
    ON CONFLICT (organization_id) DO UPDATE SET last_number = incident_counters.last_number + 1 RETURNING last_number`);
  return Number((r.rows[0] as { last_number: string | number }).last_number);
}

/** The ONLY place that validates a status change against the shared state machine (no other code path writes incidents.status; a test greps for it). */
export function assertTransition(from: IncidentStatus, to: IncidentStatus): void {
  if (!canTransition(from, to)) throw new Error(`illegal incident transition ${from} -> ${to}`);
}

/** Row fields the status-changing statements touch. `resolved` fields are cleared on reopen. */
export type StatusPatch =
  | { to: 'resolved'; resolvedAt: Date; resolutionType: string; resolutionNote: string }
  | { to: 'postmortem'; postmortem: string; postmortemAt: Date }
  | { to: Exclude<IncidentStatus, 'resolved' | 'postmortem'> };

/** Builds the column set for a transition, enforcing the state machine. Reopen (resolved -> investigating) clears the resolution and counts the reopen. */
export function statusColumns(from: IncidentStatus, p: StatusPatch, now: Date): Record<string, unknown> {
  assertTransition(from, p.to);
  if (p.to === 'resolved') return { status: 'resolved', resolvedAt: p.resolvedAt, resolutionType: p.resolutionType, resolutionNote: p.resolutionNote };
  if (p.to === 'postmortem') return { status: 'postmortem', postmortem: p.postmortem, postmortemAt: p.postmortemAt };
  if (from === 'resolved') return { status: p.to, resolvedAt: null, resolutionType: null, resolutionNote: null, reopenedCount: sql`${schema.incidents.reopenedCount} + 1`, lastReopenedAt: now };
  return { status: p.to };
}
