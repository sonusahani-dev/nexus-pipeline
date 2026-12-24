import { sql } from 'drizzle-orm';
import type { TenantTx } from '@nexus/database';

export const IMPACT_WINDOW_MIN = 5;
export const IMPACT_WINDOW_MAX = 120;
export const IMPACT_WINDOW_DEFAULT = 30;
/** error_events are retained for 30 days (partition retention): a window reaching further back has no event-level data. */
export const EVENT_RETENTION_DAYS = 30;
const GROUP_LIMIT = 100;

export interface ImpactDeployment { id: string; projectId: string; environmentId: string; serviceId: string | null; release: string; previousRelease: string | null; occurredAt: Date }

export interface ImpactGroup { id: string; title: string | null; type: string; service: string; status: string; firstSeenAt: string; occurrenceCount: number; regressedAt: string | null }
export interface ServiceCounts { serviceId: string; service: string; before: number; after: number }
export interface DeploymentImpact {
  deploymentId: string;
  windowMinutes: number;
  /** Raw windows: before = [from, to), after = [from, to] (inclusive). `afterComplete` is false while the after window still extends into the future. */
  windows: { before: { from: string; to: string }; after: { from: string; to: string }; afterComplete: boolean };
  scope: { projectId: string; environmentId: string; serviceId: string | null };
  /** True when the before window reaches past the 30-day event retention: counts are then null and only group-level data is returned. */
  eventsExpired: boolean;
  errorBefore: number | null;
  errorAfter: number | null;
  /** Error events (severity error/fatal) after the deployment that carry the deployed release / the previous release. */
  errorAfterOnRelease: number | null;
  errorAfterOnPreviousRelease: number | null;
  byService: ServiceCounts[] | null;
  newGroups: ImpactGroup[];
  regressedGroups: ImpactGroup[];
  note: string;
}

const NOTE = 'Association by time and release, not causation.';
const iso = (d: Date) => d.toISOString();

interface GroupRow { id: string; title: string | null; type: string; service: string; status: string; first_seen_at: Date | string; occurrence_count: number | string; regressed_at: Date | string | null }
const toGroup = (r: GroupRow): ImpactGroup => ({ id: r.id, title: r.title, type: r.type, service: r.service, status: r.status, firstSeenAt: new Date(r.first_seen_at).toISOString(), occurrenceCount: Number(r.occurrence_count), regressedAt: r.regressed_at ? new Date(r.regressed_at).toISOString() : null });

/**
 * Deterministic impact of one deployment D (project P, environment E, optional service S, release R, time T) over a window W (plan B2.3):
 *  - `newGroups`: groups in (E, S?) first seen in [T, T+W] whose first_seen_release is R;
 *  - `regressedGroups`: groups in (E, S?) that regressed in [T, T+W];
 *  - error counts (events with severity error/fatal, same environment, same service filter) in [T-W, T) and [T, T+W], per service as well,
 *    plus the count after T carrying R and the count still carrying the previous release.
 * Runs inside the caller's tenant transaction only (RLS scopes every statement). No AI, no scoring.
 */
export async function computeImpact(tx: TenantTx, d: ImpactDeployment, windowMinutes: number, now: Date = new Date()): Promise<DeploymentImpact> {
  const t = d.occurredAt;
  const w = windowMinutes * 60_000;
  const before = new Date(t.getTime() - w);
  const after = new Date(t.getTime() + w);
  const expired = before.getTime() < now.getTime() - EVENT_RETENTION_DAYS * 86_400_000;
  const svcEvents = d.serviceId ? sql`AND e.service_id = ${d.serviceId}` : sql``;
  const svcGroups = d.serviceId ? sql`AND g.service_id = ${d.serviceId}` : sql``;

  let counts: Pick<DeploymentImpact, 'errorBefore' | 'errorAfter' | 'errorAfterOnRelease' | 'errorAfterOnPreviousRelease' | 'byService'> = { errorBefore: null, errorAfter: null, errorAfterOnRelease: null, errorAfterOnPreviousRelease: null, byService: null };
  if (!expired) {
    const prev = d.previousRelease;
    const res = await tx.execute(sql`
      SELECT e.service_id, s.name AS service,
        count(*) FILTER (WHERE e.occurred_at < ${iso(t)}::timestamptz)::int AS before,
        count(*) FILTER (WHERE e.occurred_at >= ${iso(t)}::timestamptz)::int AS after,
        count(*) FILTER (WHERE e.occurred_at >= ${iso(t)}::timestamptz AND e.release = ${d.release})::int AS on_release,
        count(*) FILTER (WHERE e.occurred_at >= ${iso(t)}::timestamptz AND ${prev}::text IS NOT NULL AND e.release = ${prev}::text)::int AS on_previous
      FROM error_events e JOIN services s ON s.organization_id = e.organization_id AND s.id = e.service_id
      WHERE e.project_id = ${d.projectId} AND e.environment_id = ${d.environmentId} AND e.severity IN ('error', 'fatal') ${svcEvents}
        AND e.occurred_at >= ${iso(before)}::timestamptz AND e.occurred_at <= ${iso(after)}::timestamptz
      GROUP BY e.service_id, s.name ORDER BY s.name, e.service_id`);
    const rows = res.rows as unknown as Array<{ service_id: string; service: string; before: number; after: number; on_release: number; on_previous: number }>;
    counts = {
      errorBefore: rows.reduce((a, r) => a + r.before, 0), errorAfter: rows.reduce((a, r) => a + r.after, 0),
      errorAfterOnRelease: rows.reduce((a, r) => a + r.on_release, 0), errorAfterOnPreviousRelease: rows.reduce((a, r) => a + r.on_previous, 0),
      byService: rows.map((r) => ({ serviceId: r.service_id, service: r.service, before: r.before, after: r.after })),
    };
  }

  const newRows = await tx.execute(sql`
    SELECT g.id, g.title, g.type, s.name AS service, g.status, g.first_seen_at, g.occurrence_count, g.regressed_at
    FROM error_groups g JOIN services s ON s.organization_id = g.organization_id AND s.id = g.service_id
    WHERE g.project_id = ${d.projectId} AND g.environment_id = ${d.environmentId} ${svcGroups}
      AND g.first_seen_release = ${d.release} AND g.first_seen_at >= ${iso(t)}::timestamptz AND g.first_seen_at <= ${iso(after)}::timestamptz
    ORDER BY g.first_seen_at, g.id LIMIT ${GROUP_LIMIT}`);
  const regRows = await tx.execute(sql`
    SELECT g.id, g.title, g.type, s.name AS service, g.status, g.first_seen_at, g.occurrence_count, g.regressed_at
    FROM error_groups g JOIN services s ON s.organization_id = g.organization_id AND s.id = g.service_id
    WHERE g.project_id = ${d.projectId} AND g.environment_id = ${d.environmentId} ${svcGroups}
      AND g.regressed_at >= ${iso(t)}::timestamptz AND g.regressed_at <= ${iso(after)}::timestamptz
    ORDER BY g.regressed_at, g.id LIMIT ${GROUP_LIMIT}`);

  return {
    deploymentId: d.id, windowMinutes,
    windows: { before: { from: iso(before), to: iso(t) }, after: { from: iso(t), to: iso(after) }, afterComplete: after.getTime() <= now.getTime() },
    scope: { projectId: d.projectId, environmentId: d.environmentId, serviceId: d.serviceId },
    eventsExpired: expired, ...counts,
    newGroups: (newRows.rows as unknown as GroupRow[]).map(toGroup), regressedGroups: (regRows.rows as unknown as GroupRow[]).map(toGroup), note: NOTE,
  };
}
