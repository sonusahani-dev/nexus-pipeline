import { sql } from 'drizzle-orm';
import { isUuid, type TenantTx } from '@nexus/database';

/**
 * Public read-only evidence reader of the errors module (plan A3.3 / A3.8). `incidents` may not import telemetry, and error_events reads belong to
 * `errors`, so correlation reads trace and activity facts through here. Every method takes ONLY a TenantTx (its RLS context scopes every statement;
 * there is no pool and no organization parameter that could override the tenant). Trace ids are customer-supplied strings: they are treated as opaque
 * equality keys, validated against ^[0-9a-f]{32}$ before use and always bound as parameters, never concatenated into SQL.
 */
export const TRACE_ID_RE = /^[0-9a-f]{32}$/;
export const isTraceId = (v: unknown): v is string => typeof v === 'string' && TRACE_ID_RE.test(v);

export interface TraceEvent { groupId: string; eventId: string; serviceId: string; traceId: string; occurredAt: Date }
export interface GroupActivity { groupId: string; firstEventAt: Date; lastEventAt: Date; events: number }

const MAX_TRACES = 50;
const MAX_EVENTS = 500;

interface TraceRow { group_id: string; event_id: string; service_id: string; trace_id: string; occurred_at: Date | string }
const toEvent = (r: TraceRow): TraceEvent => ({ groupId: r.group_id, eventId: r.event_id, serviceId: r.service_id, traceId: r.trace_id, occurredAt: new Date(r.occurred_at) });
const validDate = (d: unknown): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

export class ErrorEvidenceReader {
  /** Events of one group that carry a trace id inside [since, until], newest first, at most `limit` (default and cap 50) distinct-trace-bounded rows. */
  async groupTraces(tx: TenantTx, q: { groupId: string; since: Date; until: Date; limit?: number }): Promise<TraceEvent[]> {
    if (!isUuid(q.groupId) || !validDate(q.since) || !validDate(q.until)) return [];
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? MAX_TRACES) || MAX_TRACES, 1), MAX_TRACES);
    const res = await tx.execute(sql`
      SELECT group_id, event_id, service_id, trace_id, occurred_at FROM error_events
      WHERE group_id = ${q.groupId} AND trace_id IS NOT NULL AND occurred_at >= ${q.since.toISOString()}::timestamptz AND occurred_at <= ${q.until.toISOString()}::timestamptz
      ORDER BY occurred_at DESC, event_id DESC LIMIT ${limit}`);
    return (res.rows as unknown as TraceRow[]).filter((r) => isTraceId(r.trace_id)).map(toEvent);
  }

  /**
   * Events of OTHER groups of the same project and environment that share one of `traceIds` inside [since, until]. The occurred_at bound lets PostgreSQL
   * prune partitions; the index is error_events_trace (organization_id, trace_id). Deterministic order.
   */
  async groupsSharingTraces(tx: TenantTx, q: { projectId: string; environmentId: string; traceIds: string[]; since: Date; until: Date; excludeGroupId?: string; limit?: number }): Promise<TraceEvent[]> {
    if (!isUuid(q.projectId) || !isUuid(q.environmentId) || !validDate(q.since) || !validDate(q.until)) return [];
    const ids = [...new Set(q.traceIds.filter(isTraceId))].sort().slice(0, MAX_TRACES);
    if (ids.length === 0) return [];
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? MAX_EVENTS) || MAX_EVENTS, 1), MAX_EVENTS);
    const list = sql.join(ids.map((t) => sql`${t}`), sql`, `);
    const exclude = q.excludeGroupId && isUuid(q.excludeGroupId) ? sql`AND group_id <> ${q.excludeGroupId}` : sql``;
    const res = await tx.execute(sql`
      SELECT group_id, event_id, service_id, trace_id, occurred_at FROM error_events
      WHERE project_id = ${q.projectId} AND environment_id = ${q.environmentId} AND trace_id IN (${list})
        AND occurred_at >= ${q.since.toISOString()}::timestamptz AND occurred_at <= ${q.until.toISOString()}::timestamptz ${exclude}
      ORDER BY occurred_at DESC, event_id DESC LIMIT ${limit}`);
    return (res.rows as unknown as TraceRow[]).map(toEvent);
  }

  /** First and last event time (and count) per group inside [since, until]; groups without an event in the window are absent. */
  async groupActivity(tx: TenantTx, q: { groupIds: string[]; since: Date; until: Date }): Promise<Map<string, GroupActivity>> {
    const out = new Map<string, GroupActivity>();
    const ids = [...new Set(q.groupIds.filter(isUuid))].sort().slice(0, 500);
    if (ids.length === 0 || !validDate(q.since) || !validDate(q.until)) return out;
    const list = sql.join(ids.map((g) => sql`${g}::uuid`), sql`, `);
    const res = await tx.execute(sql`
      SELECT group_id, min(occurred_at) AS first_at, max(occurred_at) AS last_at, count(*)::int AS n FROM error_events
      WHERE group_id IN (${list}) AND occurred_at >= ${q.since.toISOString()}::timestamptz AND occurred_at <= ${q.until.toISOString()}::timestamptz
      GROUP BY group_id`);
    for (const r of res.rows as unknown as Array<{ group_id: string; first_at: Date | string; last_at: Date | string; n: number }>) {
      out.set(r.group_id, { groupId: r.group_id, firstEventAt: new Date(r.first_at), lastEventAt: new Date(r.last_at), events: r.n });
    }
    return out;
  }
}
