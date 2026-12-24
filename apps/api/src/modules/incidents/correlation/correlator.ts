import { and, eq, gt, inArray, isNotNull, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { schema } from '@nexus/database';
import { CORRELATION_WINDOW_S, DEPENDENCY_CORRELATION_WINDOW_S, OPEN_INCIDENT_STATUSES, TRACE_CORRELATION_WINDOW_S, isSeverity, type Severity } from '@nexus/shared';
import { ErrorEvidenceReader } from '../../errors/index.js';
import { effectiveDependencies } from '../dependencies/index.js';
import type { Tx } from '../incident-core.js';
import { attachSubject, lockProjectEnvironment, type AttachOutcome } from './attach-subject.js';
import { decide, type Anchor, type CandidateIncident, type Decision, type LinkedGroup } from './decide.js';

const L = schema.incidentLinks;
const G = schema.errorGroups;
const OPEN = [...OPEN_INCIDENT_STATUSES];
const MAX_CANDIDATES = 200;

export interface Subject { id: string; organizationId: string; projectId: string; environmentId: string; serviceId: string }

/** Loads a group UNDER the transaction's tenant context (RLS): a group of another tenant is simply not there. */
export async function loadSubject(tx: Tx, organizationId: string, groupId: string): Promise<Subject | null> {
  const [g] = await tx.select({ id: G.id, organizationId: G.organizationId, projectId: G.projectId, environmentId: G.environmentId, serviceId: G.serviceId }).from(G).where(and(eq(G.organizationId, organizationId), eq(G.id, groupId)));
  return g ?? null;
}

/** The non-resolved incident that holds an active link to the group (at most one by the attachSubject invariant; lowest number if legacy data ever had two). */
export async function activeIncidentOfGroup(tx: Tx, organizationId: string, groupId: string): Promise<{ id: string; number: number } | null> {
  const [r] = await tx.select({ id: schema.incidents.id, number: schema.incidents.number }).from(L)
    .innerJoin(schema.incidents, and(eq(schema.incidents.organizationId, L.organizationId), eq(schema.incidents.id, L.incidentId)))
    .where(and(eq(L.organizationId, organizationId), eq(L.kind, 'error_group'), eq(L.refKey, groupId), isNull(L.removedAt), inArray(schema.incidents.status, OPEN)))
    .orderBy(schema.incidents.number).limit(1);
  return r ?? null;
}

/**
 * DB part of the correlator (plan A3.3): gathers rows in the caller's transaction, then calls the pure `decide`. Reads only; the caller attaches.
 * Candidates are OPEN incidents of the SAME (project, environment) with last_signal_at within 30 minutes, minus incidents in which a human removed this
 * group's link (tombstone). A group from another environment or project can therefore never be attached. Returns null when nothing correlates.
 */
export async function correlateGroup(tx: Tx, subject: Subject, now: Date, reader: ErrorEvidenceReader = new ErrorEvidenceReader()): Promise<Decision | null> {
  const org = subject.organizationId;
  await lockProjectEnvironment(tx, org, subject.projectId, subject.environmentId);
  const since = new Date(now.getTime() - CORRELATION_WINDOW_S * 1000);
  const tomb = tx.select({ i: L.incidentId }).from(L).where(and(eq(L.organizationId, org), eq(L.kind, 'error_group'), eq(L.refKey, subject.id), isNotNull(L.removedAt)));
  const rows = await tx.select({ id: schema.incidents.id, number: schema.incidents.number, severity: schema.incidents.severity }).from(schema.incidents)
    .where(and(eq(schema.incidents.organizationId, org), eq(schema.incidents.projectId, subject.projectId), eq(schema.incidents.environmentId, subject.environmentId),
      inArray(schema.incidents.status, OPEN), gt(schema.incidents.lastSignalAt, since), notInArray(schema.incidents.id, tomb)))
    .orderBy(schema.incidents.number, schema.incidents.id).limit(MAX_CANDIDATES);
  const candidates: CandidateIncident[] = rows.flatMap((r) => (isSeverity(r.severity) ? [{ id: r.id, number: r.number, severity: r.severity as Severity }] : []));
  if (candidates.length === 0) return null; // cheap exit: nothing is open here

  // Active error-group links of the candidates, with the linked group's service and last event time (same project and environment only).
  const linkedRows = await tx.select({ linkId: L.id, incidentId: L.incidentId, groupId: G.id, serviceId: G.serviceId, lastSeenAt: G.lastSeenAt }).from(L)
    .innerJoin(G, and(eq(G.organizationId, L.organizationId), eq(sql`${G.id}::text`, L.refKey)))
    .where(and(eq(L.organizationId, org), eq(L.kind, 'error_group'), isNull(L.removedAt), inArray(L.incidentId, candidates.map((c) => c.id)),
      eq(G.projectId, subject.projectId), eq(G.environmentId, subject.environmentId), ne(G.id, subject.id)))
    .orderBy(L.id).limit(2000);
  const linked: LinkedGroup[] = linkedRows;
  if (linked.length === 0) return null;

  const traceSince = new Date(now.getTime() - TRACE_CORRELATION_WINDOW_S * 1000);
  const subjectEvents = await reader.groupTraces(tx, { groupId: subject.id, since: traceSince, until: now });
  const otherEvents = subjectEvents.length === 0 ? [] : await reader.groupsSharingTraces(tx, {
    projectId: subject.projectId, environmentId: subject.environmentId, traceIds: subjectEvents.map((e) => e.traceId), since: traceSince, until: now, excludeGroupId: subject.id,
  });

  // C2 inputs are loaded only when they can matter (an anchor seen in the last 10 minutes).
  const depSince = new Date(now.getTime() - DEPENDENCY_CORRELATION_WINDOW_S * 1000);
  const anchors: Anchor[] = linked.filter((l) => l.lastSeenAt.getTime() > depSince.getTime()).map((l) => ({ ...l, lastEventAt: l.lastSeenAt }));
  let edges: Array<{ id: string; sourceServiceId: string; targetServiceId: string; directed: boolean; declared: boolean }> = [];
  let firstEventAt: Date | null = null;
  if (anchors.length > 0) {
    edges = (await effectiveDependencies(tx, subject.projectId, subject.environmentId)).map((e) => ({ id: e.id, sourceServiceId: e.sourceServiceId, targetServiceId: e.targetServiceId, directed: e.directed, declared: e.declared }));
    if (edges.length > 0) firstEventAt = (await reader.groupActivity(tx, { groupIds: [subject.id], since: depSince, until: now })).get(subject.id)?.firstEventAt ?? null;
  }

  return decide({ now, candidates, subject: { groupId: subject.id, serviceId: subject.serviceId, firstEventAt }, subjectEvents, otherEvents, linked, anchors, edges });
}

export type CorrelateResult =
  | { kind: 'already_linked'; incidentId: string }
  | { kind: 'none' }
  | { kind: 'blocked'; decision: Decision; attach: AttachOutcome }  // decision found but the link was not written (tombstone / active elsewhere)
  | { kind: 'attached'; decision: Decision; attach: AttachOutcome };

/** Decide and attach in the caller's tenant transaction (the lock is taken first). Idempotent: a group that is already active in an open incident is left alone. */
export async function correlateAndAttach(tx: Tx, subject: Subject, now: Date, reader?: ErrorEvidenceReader): Promise<CorrelateResult> {
  await lockProjectEnvironment(tx, subject.organizationId, subject.projectId, subject.environmentId);
  const existing = await activeIncidentOfGroup(tx, subject.organizationId, subject.id);
  if (existing) return { kind: 'already_linked', incidentId: existing.id };
  const decision = await correlateGroup(tx, subject, now, reader);
  if (!decision) return { kind: 'none' };
  const attach = await attachSubject(tx, { id: decision.incidentId, organizationId: subject.organizationId, projectId: subject.projectId, environmentId: subject.environmentId },
    { kind: 'error_group', id: subject.id }, decision.reason, decision.evidence as unknown as Record<string, unknown>, { correlator: decision.correlator, addedByType: 'system' });
  return { kind: attach.outcome === 'attached' || attach.outcome === 'exists' ? 'attached' : 'blocked', decision, attach };
}
