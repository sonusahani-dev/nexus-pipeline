import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { DB_APP, ProblemException } from '../platform/index.js';

export interface ErrorGroupView {
  id: string; title: string | null; type: string; culprit: string | null; status: string; service: string; environment: string;
  firstSeenAt: string; lastSeenAt: string; occurrenceCount: number; fingerprint: string; fpVersion: string;
  /** Lifecycle (migration 0006, task 3.7). */
  regressed: boolean; regressedAt: string | null; resolvedAt: string | null; resolvedInRelease: string | null; ignoredUntil: string | null;
  /** Release of the group's first event and of its newest event that carried a release (migration 0011, additive), null when none was reported. */
  firstSeenRelease: string | null; lastSeenRelease: string | null;
}
export interface ErrorEventView {
  id: string; eventId: string; occurredAt: string; severity: string; type: string; message: string | null; handled: boolean; release: string | null;
  frames: unknown; attributes: unknown; flags: string[];
}
export interface ErrorListPage { items: ErrorGroupView[]; nextCursor: string | null }

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const notFound = () => new ProblemException(404, 'not_found', 'resource not found');

const encodeCursor = (t: Date, id: string) => Buffer.from(JSON.stringify({ t: t.toISOString(), id })).toString('base64url');
function decodeCursor(c: string): { t: Date; id: string } {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { t?: unknown; id?: unknown };
    const t = new Date(String(v.t));
    if (!Number.isNaN(t.getTime()) && typeof v.id === 'string' && isUuid(v.id)) return { t, id: v.id };
  } catch { /* fall through */ }
  throw new ProblemException(400, 'invalid_cursor', 'cursor is not valid');
}

/**
 * Tenant-scoped read side of error groups (Phase 1 dashboard). The organization id comes from the URL and is the ONLY thing that
 * selects the tenant: RLS then hides every other organization's rows, so a foreign id is simply "not found" (404, never 403).
 */
@Injectable()
export class ErrorsReadService {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  async list(orgId: string, q: { limit?: number; cursor?: string; status?: string }): Promise<ErrorListPage> {
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;
    if (q.status && !['unresolved', 'resolved', 'ignored'].includes(q.status)) throw new ProblemException(400, 'invalid_status', 'status must be unresolved, resolved or ignored');
    return withTenant(this.db, orgId, async (tx) => {
      await this.requireOrg(tx, orgId);
      const g = schema.errorGroups;
      const rows = await tx.select({ g, service: schema.services.name, environment: schema.environments.name })
        .from(g)
        .innerJoin(schema.services, and(eq(schema.services.organizationId, g.organizationId), eq(schema.services.id, g.serviceId)))
        .innerJoin(schema.environments, and(eq(schema.environments.organizationId, g.organizationId), eq(schema.environments.id, g.environmentId)))
        .where(and(
          q.status ? eq(g.status, q.status) : undefined,
          cursor ? or(lt(g.lastSeenAt, cursor.t), and(eq(g.lastSeenAt, cursor.t), lt(g.id, cursor.id))) : undefined,
        ))
        .orderBy(desc(g.lastSeenAt), desc(g.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map((r) => toGroupView(r.g, r.service, r.environment)), nextCursor: rows.length > limit && last ? encodeCursor(last.g.lastSeenAt, last.g.id) : null };
    });
  }

  async detail(orgId: string, groupId: string): Promise<{ group: ErrorGroupView; events: ErrorEventView[] }> {
    if (!isUuid(groupId)) throw notFound();
    return withTenant(this.db, orgId, async (tx) => {
      await this.requireOrg(tx, orgId);
      const g = schema.errorGroups;
      const [row] = await tx.select({ g, service: schema.services.name, environment: schema.environments.name })
        .from(g)
        .innerJoin(schema.services, and(eq(schema.services.organizationId, g.organizationId), eq(schema.services.id, g.serviceId)))
        .innerJoin(schema.environments, and(eq(schema.environments.organizationId, g.organizationId), eq(schema.environments.id, g.environmentId)))
        .where(eq(g.id, groupId));
      if (!row) throw notFound();
      const e = schema.errorEvents;
      const events = await tx.select().from(e).where(eq(e.groupId, groupId)).orderBy(desc(e.occurredAt), desc(e.id)).limit(20);
      return {
        group: toGroupView(row.g, row.service, row.environment),
        events: events.map((x) => ({ id: x.id, eventId: x.eventId, occurredAt: x.occurredAt.toISOString(), severity: x.severity, type: x.type, message: x.message, handled: x.handled, release: x.release, frames: x.frames, attributes: x.attributes, flags: x.flags })),
      };
    });
  }

  /** The organization must be visible under its own tenant context; an unknown or foreign id is 404. */
  private async requireOrg(tx: TenantTx, orgId: string): Promise<void> {
    const r = await tx.select({ id: schema.organizations.id }).from(schema.organizations).where(and(eq(schema.organizations.id, orgId), sql`${schema.organizations.deletedAt} is null`));
    if (r.length === 0) throw notFound();
  }
}

export function toGroupView(g: typeof schema.errorGroups.$inferSelect, service: string, environment: string): ErrorGroupView {
  return {
    id: g.id, title: g.title, type: g.type, culprit: g.culprit, status: g.status, service, environment, fingerprint: g.fingerprint, fpVersion: g.fpVersion,
    firstSeenAt: g.firstSeenAt.toISOString(), lastSeenAt: g.lastSeenAt.toISOString(), occurrenceCount: g.occurrenceCount,
    regressed: g.regressed, regressedAt: g.regressedAt?.toISOString() ?? null, resolvedAt: g.resolvedAt?.toISOString() ?? null,
    resolvedInRelease: g.resolvedInRelease, ignoredUntil: g.ignoredUntil?.toISOString() ?? null,
    firstSeenRelease: g.firstSeenRelease ?? null, lastSeenRelease: g.lastSeenRelease ?? null,
  };
}
