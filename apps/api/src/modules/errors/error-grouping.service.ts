import { Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { FP_VERSION, culprit as culpritOf, fingerprint as fingerprintOf, uuidv7, type StoredEvent } from '@nexus/shared';

export interface GroupingContext { organizationId: string; projectId: string; environmentId: string }
export interface GroupedEvent { event: StoredEvent; serviceId: string; fingerprint: string; fpVersion: string; culprit?: string }
export interface Occurrence { groupId: string; count: number; firstSeen: Date; lastSeen: Date; title: string; culprit?: string }
/** A group touched by a batch; `inserted` is true only for the request that created the row (RETURNING (xmax = 0)). */
export interface GroupRef { id: string; inserted: boolean }
/** A group that flipped resolved -> unresolved (regression) in this transaction; `regressedAt` is the cycle identity. */
export interface GroupFlip { groupId: string; regressedAt: Date }

/** Events within this window after `resolved_at` only count (deploy tail, in-flight requests): ARCHITECTURE section 7 grace period. */
export const REGRESSION_GRACE_SECONDS = 60;

const key = (serviceId: string, fp: string) => `${serviceId}|${fp}`;
const TITLE_MAX = 500;

/**
 * Error grouping with fingerprint v1 (ARCHITECTURE section 8). Counters are advanced ONLY from rows that were actually
 * inserted (ADR-004 3.2), so a redelivery or a duplicate event never double-counts. All writes run inside the caller's
 * tenant transaction; groups are touched in a deterministic order so concurrent batches cannot deadlock.
 */
@Injectable()
export class ErrorGroupingService {
  classify(events: StoredEvent[], serviceIds: Map<string, string>): GroupedEvent[] {
    return events.map((event) => {
      const fp = fingerprintOf({ type: event.type, message: event.message, frames: event.frames, fingerprintOverride: event.fingerprintOverride });
      const c = culpritOf(event.frames);
      return { event, serviceId: serviceIds.get(event.service)!, fingerprint: fp.fingerprint, fpVersion: fp.fpVersion, ...(c ? { culprit: c } : {}) };
    });
  }

  /** Creates missing groups and returns the id (and whether this call inserted it) of every (service, fingerprint) group touched by the batch. */
  async ensureGroups(tx: TenantTx, ctx: GroupingContext, grouped: GroupedEvent[]): Promise<Map<string, GroupRef>> {
    const byGroup = new Map<string, GroupedEvent[]>();
    for (const g of grouped) { const k = key(g.serviceId, g.fingerprint); byGroup.set(k, [...(byGroup.get(k) ?? []), g]); }
    const rows = [...byGroup.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, list]) => {
      const times = list.map((x) => Date.parse(x.event.occurredAt));
      const newest = list.reduce((p, c) => (Date.parse(c.event.occurredAt) >= Date.parse(p.event.occurredAt) ? c : p));
      // release tracking (migration 0011, FD-5 edit 2): the release of the EARLIEST event in the batch, fixed for the life of the row (insert only; the conflict branch below never touches it)
      const earliest = list.reduce((p, c) => (Date.parse(c.event.occurredAt) < Date.parse(p.event.occurredAt) ? c : p));
      return {
        id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, environmentId: ctx.environmentId, serviceId: list[0]!.serviceId,
        fingerprint: list[0]!.fingerprint, fpVersion: list[0]!.fpVersion === 'custom' ? 'custom' : FP_VERSION, type: newest.event.type,
        title: newest.event.message.slice(0, TITLE_MAX), culprit: newest.culprit ?? null,
        firstSeenAt: new Date(Math.min(...times)), lastSeenAt: new Date(Math.max(...times)), occurrenceCount: 0,
        firstSeenRelease: earliest.event.release ?? null,
      };
    });
    const out = new Map<string, GroupRef>();
    for (const r of await tx.insert(schema.errorGroups).values(rows)
      .onConflictDoUpdate({ target: [schema.errorGroups.organizationId, schema.errorGroups.projectId, schema.errorGroups.environmentId, schema.errorGroups.serviceId, schema.errorGroups.fingerprint], set: { fingerprint: sql`error_groups.fingerprint` } }) // no-op update: returns the id and takes the row lock
      .returning({ id: schema.errorGroups.id, serviceId: schema.errorGroups.serviceId, fingerprint: schema.errorGroups.fingerprint, inserted: sql<boolean>`(xmax = 0)` })) {
      out.set(key(r.serviceId, r.fingerprint), { id: r.id, inserted: r.inserted === true });
    }
    return out;
  }

  /**
   * Applies per-group counter deltas computed from the rows that were really inserted, then runs the regression flip (plan A2.5): a
   * `resolved` group whose newest NEWLY inserted event is later than resolved_at + 60 s becomes `unresolved` with regressed = true. The
   * conditional UPDATE is the arbiter: only the statement that actually changes the row returns a flip, so exactly one transition (and one
   * fast-path job) exists per resolve cycle. `ignored` groups never flip; events inside the grace window only count.
   */
  async recordOccurrences(tx: TenantTx, occurrences: Occurrence[]): Promise<GroupFlip[]> {
    const flips: GroupFlip[] = [];
    for (const o of [...occurrences].sort((a, b) => (a.groupId < b.groupId ? -1 : 1))) {
      await tx.execute(sql`UPDATE error_groups SET
          occurrence_count = occurrence_count + ${o.count},
          first_seen_at = LEAST(first_seen_at, ${o.firstSeen}::timestamptz),
          title = CASE WHEN ${o.lastSeen}::timestamptz >= last_seen_at THEN ${o.title} ELSE title END,
          culprit = CASE WHEN ${o.lastSeen}::timestamptz >= last_seen_at THEN COALESCE(${o.culprit ?? null}, culprit) ELSE culprit END,
          last_seen_at = GREATEST(last_seen_at, ${o.lastSeen}::timestamptz),
          last_seen_release = COALESCE((SELECT e.release FROM error_events e WHERE e.organization_id = error_groups.organization_id AND e.group_id = error_groups.id AND e.release IS NOT NULL
            ORDER BY e.occurred_at DESC LIMIT 1), last_seen_release)
        WHERE id = ${o.groupId}`);
      const flipped = await tx.execute(sql`UPDATE error_groups SET status = 'unresolved', regressed = true, regressed_at = now()
        WHERE id = ${o.groupId} AND status = 'resolved' AND resolved_at < ${o.lastSeen}::timestamptz - make_interval(secs => ${REGRESSION_GRACE_SECONDS})
        RETURNING regressed_at`);
      const row = flipped.rows[0] as { regressed_at: Date | string } | undefined;
      if (row) flips.push({ groupId: o.groupId, regressedAt: new Date(row.regressed_at) });
    }
    return flips;
  }
}

export { eq };
