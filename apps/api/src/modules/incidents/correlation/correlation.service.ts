import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import { OPEN_INCIDENT_STATUSES } from '@nexus/shared';
import { CLOCK, DB_APP, ProblemException, recordAudit, type AuditEntry, type Clock } from '../../platform/index.js';
import { appendEvent, type Tx } from '../incident-core.js';
import { attachSubject } from './attach-subject.js';

const I = schema.incidents;
const L = schema.incidentLinks;
const G = schema.errorGroups;
const OPEN = [...OPEN_INCIDENT_STATUSES];

const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
const versionConflict = (current: number) => new ProblemException(409, 'version_conflict', 'the incident was changed by someone else: reload and retry', {}, { current_version: current });
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** `kind` is a free string here so that an unsupported kind is a 422 invalid_link_kind (plan A3.5) and not a generic validation failure. */
export const addLinkSchema = z.strictObject({
  kind: z.string().min(1).max(40),
  ref_id: z.string().refine(isUuid, 'must be a UUID'),
  note: z.string().trim().min(1).max(500).optional(),
  expected_version: z.number().int().min(1).max(2_147_483_647),
});
export type AddLinkBody = z.infer<typeof addLinkSchema>;

export const ONSET_WINDOW_S = 60;
const CANDIDATES_DEFAULT = 20;
const CANDIDATES_MAX = 50;

/** Identity comes ONLY from the validated session and membership. */
export interface LinkActor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

type LinkRow = typeof L.$inferSelect;
const linkView = (l: LinkRow) => ({
  id: l.id, kind: l.kind, ref_id: l.refId, ref_text: l.refText, reason: l.reason, correlator: l.correlator, correlator_version: l.correlatorVersion, evidence: l.evidence,
  added_by_type: l.addedByType, added_at: iso(l.addedAt), removed_at: iso(l.removedAt),
});

/** Link write endpoints and the read-time "possibly related" suggestions (plan A3.5). Tenant from req.org only; foreign ids are invisible (404). */
@Injectable()
export class CorrelationService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}
  private now(): Date { return new Date(this.clock.now()); }

  /**
   * READ ONLY. Groups of the incident's (project, environment) whose first event is within 60 s of the incident's first signal and that are not linked
   * (active link here or in another open incident, or a tombstone here). Never writes: time proximity alone never attaches anything.
   */
  async relatedCandidates(orgId: string, id: string, limitRaw: string | undefined) {
    if (!isUuid(id)) throw notFound();
    let limit = CANDIDATES_DEFAULT;
    if (limitRaw !== undefined && limitRaw !== '') {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > CANDIDATES_MAX) throw new ProblemException(400, 'invalid_limit', `limit must be an integer between 1 and ${CANDIDATES_MAX}`);
      limit = n;
    }
    return withTenant(this.db, orgId, async (tx) => {
      const [inc] = await tx.select().from(I).where(and(eq(I.organizationId, orgId), eq(I.id, id)));
      if (!inc) throw notFound();
      const open = sql.join(OPEN.map((s) => sql`${s}`), sql`, `);
      const rows = await tx.execute(sql`
        SELECT g.id, g.type, g.title, g.status, g.service_id, s.name AS service_name, g.first_seen_at, g.last_seen_at, g.occurrence_count,
               extract(epoch FROM (g.first_seen_at - ${inc.firstSignalAt.toISOString()}::timestamptz))::float8 AS delta
        FROM error_groups g LEFT JOIN services s ON s.organization_id = g.organization_id AND s.id = g.service_id
        WHERE g.organization_id = ${orgId} AND g.project_id = ${inc.projectId} AND g.environment_id = ${inc.environmentId}
          AND g.first_seen_at BETWEEN ${inc.firstSignalAt.toISOString()}::timestamptz - make_interval(secs => ${ONSET_WINDOW_S}) AND ${inc.firstSignalAt.toISOString()}::timestamptz + make_interval(secs => ${ONSET_WINDOW_S})
          AND NOT EXISTS (SELECT 1 FROM incident_links l WHERE l.organization_id = g.organization_id AND l.kind = 'error_group' AND l.ref_id = g.id AND l.incident_id = ${id})
          AND NOT EXISTS (SELECT 1 FROM incident_links l JOIN incidents i2 ON i2.organization_id = l.organization_id AND i2.id = l.incident_id
                          WHERE l.organization_id = g.organization_id AND l.kind = 'error_group' AND l.ref_id = g.id AND l.removed_at IS NULL AND i2.status IN (${open}))
        ORDER BY abs(extract(epoch FROM (g.first_seen_at - ${inc.firstSignalAt.toISOString()}::timestamptz))), g.id
        LIMIT ${limit}`);
      return {
        items: (rows.rows as Array<{ id: string; type: string; title: string | null; status: string; service_id: string; service_name: string | null; first_seen_at: Date | string; last_seen_at: Date | string; occurrence_count: number | string; delta: number }>).map((r) => ({
          group: { id: r.id, type: r.type, title: r.title, status: r.status, service_id: r.service_id, service_name: r.service_name, first_seen_at: new Date(r.first_seen_at).toISOString(), last_seen_at: new Date(r.last_seen_at).toISOString(), occurrence_count: Number(r.occurrence_count) },
          onset_delta_seconds: r.delta, reason: 'same_onset' as const,
        })),
      };
    });
  }

  /** Manual attach (reason 'manual'). Same transaction: link, timeline event `link_attached`, audit `incident.link_added`, version +1. */
  async addLink(a: LinkActor, id: string, body: AddLinkBody) {
    if (!isUuid(id)) throw notFound();
    if (body.kind !== 'error_group') throw new ProblemException(422, 'invalid_link_kind', 'only error_group links can be added manually');
    const now = this.now();
    return withTenant(this.db, a.organizationId, async (tx) => {
      const [inc] = await tx.select().from(I).where(and(eq(I.organizationId, a.organizationId), eq(I.id, id))).for('update');
      if (!inc) throw notFound();
      if (inc.version !== body.expected_version) throw versionConflict(inc.version);
      if (!(OPEN as readonly string[]).includes(inc.status)) throw new ProblemException(409, 'incident_closed', 'links cannot be added to a resolved incident: reopen it first');
      const [g] = await tx.select({ id: G.id, projectId: G.projectId, environmentId: G.environmentId }).from(G).where(and(eq(G.organizationId, a.organizationId), eq(G.id, body.ref_id)));
      if (!g || g.projectId !== inc.projectId) throw notFound(); // foreign tenant and foreign project look the same
      if (g.environmentId !== inc.environmentId) throw new ProblemException(422, 'subject_scope_mismatch', 'the error group belongs to another environment than the incident');

      const target = { id: inc.id, organizationId: a.organizationId, projectId: inc.projectId, environmentId: inc.environmentId };
      const evidence: Record<string, unknown> = body.note ? { note: body.note } : {};
      const r = await attachSubject(tx, target, { kind: 'error_group', id: g.id }, 'manual', evidence, { correlator: 'manual', addedByType: 'user', addedById: a.userId, timeline: false });
      if (r.outcome === 'active_elsewhere') throw new ProblemException(409, 'already_linked', `the error group is already linked to open incident #${r.otherIncidentNumber}`, {}, { incident_id: r.otherIncidentId, incident_number: r.otherIncidentNumber });
      const linkId = r.outcome === 'attached' || r.outcome === 'exists' || r.outcome === 'tombstoned' ? r.linkId : '';
      let restored = false;
      if (r.outcome === 'exists') return linkView(await this.loadLink(tx, a.organizationId, id, linkId)); // idempotent: nothing written
      if (r.outcome === 'tombstoned') {
        // A human decision may be reversed by a human: clear the tombstone (the only columns nexus_app may update).
        await tx.update(L).set({ removedAt: null, removedBy: null }).where(and(eq(L.organizationId, a.organizationId), eq(L.id, linkId)));
        restored = true;
      }
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: id, kind: 'link_attached', actorType: 'user', actorId: a.userId, data: { link_id: linkId, kind: 'error_group', ref_id: g.id, reason: 'manual', restored } });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.link_added', targetType: 'incident', targetId: id, data: { link_id: linkId, kind: 'error_group', ref_id: g.id, reason: 'manual', restored }, ...a.audit });
      await this.bump(tx, a.organizationId, inc.id, inc.version, now);
      return linkView(await this.loadLink(tx, a.organizationId, id, linkId));
    });
  }

  /** Tombstones a link (removed_at/removed_by): the row stays and the engine never re-adds it. Idempotent. */
  async removeLink(a: LinkActor, id: string, linkId: string): Promise<void> {
    if (!isUuid(id) || !isUuid(linkId)) throw notFound();
    const now = this.now();
    await withTenant(this.db, a.organizationId, async (tx) => {
      const [inc] = await tx.select().from(I).where(and(eq(I.organizationId, a.organizationId), eq(I.id, id))).for('update');
      if (!inc) throw notFound();
      const [l] = await tx.select().from(L).where(and(eq(L.organizationId, a.organizationId), eq(L.incidentId, id), eq(L.id, linkId)));
      if (!l) throw notFound(); // also a link of another incident or tenant
      if (l.removedAt) return;
      await tx.update(L).set({ removedAt: now, removedBy: a.userId }).where(and(eq(L.organizationId, a.organizationId), eq(L.id, linkId), isNull(L.removedAt)));
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: id, kind: 'link_detached', actorType: 'user', actorId: a.userId, data: { link_id: linkId, kind: l.kind, ref_id: l.refId, reason: l.reason } });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.link_removed', targetType: 'incident', targetId: id, data: { link_id: linkId, kind: l.kind, ref_id: l.refId, reason: l.reason }, ...a.audit });
      await this.bump(tx, a.organizationId, inc.id, inc.version, now);
    });
  }

  private async loadLink(tx: Tx, orgId: string, incidentId: string, linkId: string): Promise<LinkRow> {
    const [l] = await tx.select().from(L).where(and(eq(L.organizationId, orgId), eq(L.incidentId, incidentId), eq(L.id, linkId)));
    if (!l) throw notFound();
    return l;
  }

  private async bump(tx: Tx, orgId: string, incidentId: string, version: number, now: Date): Promise<void> {
    const rows = await tx.update(I).set({ updatedAt: now, version: sql`${I.version} + 1` }).where(and(eq(I.organizationId, orgId), eq(I.id, incidentId), eq(I.version, version))).returning({ id: I.id });
    if (rows.length === 0) throw versionConflict(version);
  }
}
