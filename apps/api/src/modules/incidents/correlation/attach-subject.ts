import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { schema } from '@nexus/database';
import { OPEN_INCIDENT_STATUSES, uuidv7 } from '@nexus/shared';
import { appendEvent, type Tx } from '../incident-core.js';
import { CORRELATOR_VERSION } from './decide.js';

const L = schema.incidentLinks;

export type LinkKind = 'error_group' | 'rule_firing' | 'deployment';
export type LinkReason = 'rule_fired' | 'same_trace' | 'dependency' | 'deployment_window' | 'manual';
export interface AttachTarget { id: string; organizationId: string; projectId: string; environmentId: string }
export interface AttachOptions {
  correlator?: string; correlatorVersion?: number; addedByType?: 'rule' | 'system' | 'user'; addedById?: string | null;
  /** Append a `link_attached` timeline event (default: for every reason except rule_fired, whose own event already tells the story). */
  timeline?: boolean;
}
export type AttachOutcome =
  | { outcome: 'attached'; linkId: string }
  | { outcome: 'exists'; linkId: string }
  | { outcome: 'tombstoned'; linkId: string }                       // a human removed this link: the engine never re-adds it
  | { outcome: 'active_elsewhere'; otherIncidentId: string; otherIncidentNumber: number };

/** The SAME per-(project, environment) advisory lock the incident engine takes (process-rule-firing.ts). Transaction-level and re-entrant inside one transaction. */
export async function lockProjectEnvironment(tx: Tx, organizationId: string, projectId: string, environmentId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inc:${organizationId}:${projectId}:${environmentId}`}, 0))`);
}

/**
 * Attaches a subject (error group, deployment or firing) to an incident, idempotently (plan A3.2 / A3.3 / A3.4). Runs in the CALLER's tenant transaction.
 *
 * Takes the engine's per-(project, environment) advisory lock FIRST (the caller may already hold it: the lock is re-entrant), so the decision below
 * is serialized against the engine and against every other attachSubject of the same scope:
 *  - the unique index incident_links_uq makes a second attach of the same (incident, kind, ref) a no-op ('exists');
 *  - a removed link keeps its row: re-attaching it is 'tombstoned' (human decisions are not overruled by the engine);
 *  - invariant: an error group has at most ONE active link to a non-resolved incident. If the group is active in another open incident, nothing is
 *    written and that incident is returned ('active_elsewhere'): correlation prefers it.
 * The target incident's own status is NOT checked here (the engine attaches while it reopens a resolved incident; the API refuses closed incidents itself).
 */
export async function attachSubject(tx: Tx, incident: AttachTarget, subject: { kind: LinkKind; id: string }, reason: LinkReason, evidence: Record<string, unknown>, opts: AttachOptions = {}): Promise<AttachOutcome> {
  const org = incident.organizationId;
  await lockProjectEnvironment(tx, org, incident.projectId, incident.environmentId);

  const [mine] = await tx.select({ id: L.id, removedAt: L.removedAt }).from(L)
    .where(and(eq(L.organizationId, org), eq(L.incidentId, incident.id), eq(L.kind, subject.kind), eq(L.refKey, subject.id)));
  if (mine) return mine.removedAt ? { outcome: 'tombstoned', linkId: mine.id } : { outcome: 'exists', linkId: mine.id };

  if (subject.kind === 'error_group') {
    const [other] = await tx.select({ incidentId: L.incidentId, number: schema.incidents.number }).from(L)
      .innerJoin(schema.incidents, and(eq(schema.incidents.organizationId, L.organizationId), eq(schema.incidents.id, L.incidentId)))
      .where(and(eq(L.organizationId, org), eq(L.kind, 'error_group'), eq(L.refKey, subject.id), isNull(L.removedAt), ne(L.incidentId, incident.id), inArray(schema.incidents.status, [...OPEN_INCIDENT_STATUSES])))
      .orderBy(schema.incidents.number).limit(1);
    if (other) return { outcome: 'active_elsewhere', otherIncidentId: other.incidentId, otherIncidentNumber: other.number };
  }

  const id = uuidv7();
  const addedByType = opts.addedByType ?? 'system';
  const inserted = await tx.insert(L).values({
    id, organizationId: org, incidentId: incident.id, kind: subject.kind, refId: subject.id, reason,
    correlator: opts.correlator ?? (reason === 'rule_fired' ? 'rule' : reason), correlatorVersion: opts.correlatorVersion ?? CORRELATOR_VERSION,
    evidence, addedByType, addedById: opts.addedById ?? null,
  }).onConflictDoNothing().returning({ id: L.id });
  if (inserted.length === 0) { // unreachable under the lock; kept so a lost race still resolves to a clean outcome
    const [now] = await tx.select({ id: L.id, removedAt: L.removedAt }).from(L).where(and(eq(L.organizationId, org), eq(L.incidentId, incident.id), eq(L.kind, subject.kind), eq(L.refKey, subject.id)));
    if (!now) throw new Error('attachSubject: insert conflicted but no link row exists');
    return now.removedAt ? { outcome: 'tombstoned', linkId: now.id } : { outcome: 'exists', linkId: now.id };
  }
  if (opts.timeline ?? reason !== 'rule_fired') {
    await appendEvent(tx, {
      organizationId: org, incidentId: incident.id, kind: 'link_attached', actorType: addedByType, actorId: opts.addedById ?? null, dedupKey: `link:${id}`,
      data: { link_id: id, kind: subject.kind, ref_id: subject.id, reason, correlator_version: opts.correlatorVersion ?? CORRELATOR_VERSION },
    });
  }
  return { outcome: 'attached', linkId: id };
}
