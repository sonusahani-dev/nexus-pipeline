import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { isUuid, type TenantTx } from '@nexus/database';

/** A suspect must be at most this old (in minutes) when it is paired with a first error group (regression-since-deploy marker, plan B2.3). */
export const MARKER_MAX_MINUTES = 60;
export const SUSPECT_WINDOW_DEFAULT_MINUTES = 60;
export const SUSPECT_WINDOW_MAX_MINUTES = 24 * 60;
const SUSPECT_LIMIT = 20;

export type SuspectReason =
  | 'deployed_before_signal'          // always present: the deployment happened inside the window before the signal
  | 'introduced_error_group'          // an error group of the scope first appeared in this release after the deployment
  | 'release_matches_error_group'     // an error group of the scope was last seen in this release
  | 'same_service'                    // the deployment targets exactly the signal's service
  | 'project_wide'                    // the deployment has no service (whole project and environment)
  | 'deployment_failed'
  | 'rolled_back';

export interface SuspectQuery {
  projectId: string;
  environmentId: string;
  /** Narrows the signal to one service: service deployments of OTHER services are excluded, project-wide deployments stay. */
  serviceId?: string | null;
  /** The signal time (for an incident: its first signal). */
  at: Date;
  windowMinutes?: number;
}

export interface SuspectDeployment {
  deploymentId: string;
  release: string;
  status: string;
  serviceId: string | null;
  serviceName: string | null;
  occurredAt: string;
  commitSha: string | null;
  url: string | null;
  previousRelease: string | null;
  minutesBefore: number;
  /** Deterministic weight (documented below); higher is more suspicious. */
  score: number;
  reasons: SuspectReason[];
  introducedGroups: number;
  releaseGroups: number;
}

export interface GroupReleaseRef { groupId: string; projectId: string; environmentId: string; firstSeenRelease: string | null; firstSeenAt: Date }
export interface SuspectMarker { deploymentId: string; release: string; occurredAt: string; minutesBefore: number }

const SCORE = { introduced: 3, releaseMatch: 2, failed: 2, sameService: 1, rolledBack: 1 } as const;

interface SuspectRow { id: string; release: string; status: string; service_id: string | null; service_name: string | null; occurred_at: Date | string; commit_sha: string | null; url: string | null; previous_release: string | null; introduced: number; on_release: number }

/**
 * Deterministic deployment correlation (plan B2.3/B2.5; no AI). PURE READ: runs only inside the caller's tenant transaction (RLS scopes every
 * statement), never writes. Public surface of the deployments module for `incidents` (edge incidents -> deployments).
 *
 * Suspect ordering (total and stable): score DESC, then deployment time DESC (closest to the signal first), then id DESC.
 * Score = 3 (a group of the scope was FIRST seen in this release after the deployment, up to the signal) + 2 (a group of the scope was LAST seen in this
 * release since the deployment) + 2 (status failed) + 1 (rolled back) + 1 (targets exactly the signal's service).
 * The output states an association by time and release; it never claims causation.
 */
@Injectable()
export class DeploymentCorrelator {
  async suspects(tx: TenantTx, q: SuspectQuery): Promise<SuspectDeployment[]> {
    if (!isUuid(q.projectId) || !isUuid(q.environmentId) || (q.serviceId != null && !isUuid(q.serviceId))) return [];
    if (!(q.at instanceof Date) || Number.isNaN(q.at.getTime())) return [];
    const minutes = Math.min(Math.max(Math.trunc(q.windowMinutes ?? SUSPECT_WINDOW_DEFAULT_MINUTES) || SUSPECT_WINDOW_DEFAULT_MINUTES, 1), SUSPECT_WINDOW_MAX_MINUTES);
    const at = q.at.toISOString();
    const svc = q.serviceId ?? null;
    const res = await tx.execute(sql`
      SELECT d.id, d.release, d.status, d.service_id, s.name AS service_name, d.occurred_at, d.commit_sha, d.url, d.previous_release,
        (SELECT count(*)::int FROM error_groups g
           WHERE g.organization_id = d.organization_id AND g.project_id = d.project_id AND g.environment_id = d.environment_id
             AND (d.service_id IS NULL OR g.service_id = d.service_id) AND (${svc}::uuid IS NULL OR g.service_id = ${svc}::uuid)
             AND g.first_seen_release = d.release AND g.first_seen_at >= d.occurred_at AND g.first_seen_at <= ${at}::timestamptz) AS introduced,
        (SELECT count(*)::int FROM error_groups g
           WHERE g.organization_id = d.organization_id AND g.project_id = d.project_id AND g.environment_id = d.environment_id
             AND (d.service_id IS NULL OR g.service_id = d.service_id) AND (${svc}::uuid IS NULL OR g.service_id = ${svc}::uuid)
             AND g.last_seen_release = d.release AND g.last_seen_at >= d.occurred_at) AS on_release
      FROM deployments d LEFT JOIN services s ON s.organization_id = d.organization_id AND s.id = d.service_id
      WHERE d.project_id = ${q.projectId} AND d.environment_id = ${q.environmentId}
        AND d.occurred_at <= ${at}::timestamptz AND d.occurred_at >= ${at}::timestamptz - make_interval(mins => ${minutes})
        AND (${svc}::uuid IS NULL OR d.service_id IS NULL OR d.service_id = ${svc}::uuid)
      ORDER BY d.occurred_at DESC, d.id DESC
      LIMIT 200`);
    const out = (res.rows as unknown as SuspectRow[]).map((r): SuspectDeployment => {
      const occurred = new Date(r.occurred_at);
      const reasons: SuspectReason[] = ['deployed_before_signal'];
      let score = 0;
      if (r.introduced > 0) { reasons.push('introduced_error_group'); score += SCORE.introduced; }
      if (r.on_release > 0) { reasons.push('release_matches_error_group'); score += SCORE.releaseMatch; }
      if (svc && r.service_id === svc) { reasons.push('same_service'); score += SCORE.sameService; }
      if (r.service_id === null) reasons.push('project_wide');
      if (r.status === 'failed') { reasons.push('deployment_failed'); score += SCORE.failed; }
      if (r.status === 'rolled_back') { reasons.push('rolled_back'); score += SCORE.rolledBack; }
      return {
        deploymentId: r.id, release: r.release, status: r.status, serviceId: r.service_id, serviceName: r.service_name, occurredAt: occurred.toISOString(),
        commitSha: r.commit_sha, url: r.url, previousRelease: r.previous_release, minutesBefore: Math.max(0, Math.floor((q.at.getTime() - occurred.getTime()) / 60_000)),
        score, reasons, introducedGroups: r.introduced, releaseGroups: r.on_release,
      };
    });
    out.sort((a, b) => b.score - a.score || (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0) || (a.deploymentId < b.deploymentId ? 1 : -1));
    return out.slice(0, SUSPECT_LIMIT);
  }

  /**
   * Regression-since-deploy marker, computed at READ time (no stored flag): for each group, the EARLIEST deployment with the same (project,
   * environment, release = the group's first_seen_release) and occurred_at <= first_seen_at, only if first_seen_at - occurred_at <= 60 minutes.
   * A late-arriving deployment event therefore corrects history on the next read. Groups without a marker are absent from the map.
   */
  async introducedBy(tx: TenantTx, groups: GroupReleaseRef[]): Promise<Map<string, SuspectMarker>> {
    const out = new Map<string, SuspectMarker>();
    const usable = groups.filter((g) => g.firstSeenRelease && isUuid(g.groupId) && isUuid(g.projectId) && isUuid(g.environmentId) && !Number.isNaN(g.firstSeenAt.getTime()));
    for (let i = 0; i < usable.length; i += 100) {
      const chunk = usable.slice(i, i + 100);
      const values = sql.join(chunk.map((g) => sql`(${g.groupId}::uuid, ${g.projectId}::uuid, ${g.environmentId}::uuid, ${g.firstSeenRelease}::text, ${g.firstSeenAt.toISOString()}::timestamptz)`), sql`, `);
      const res = await tx.execute(sql`
        SELECT v.gid, d.id, d.release, d.occurred_at, v.seen_at FROM (VALUES ${values}) AS v(gid, pid, eid, rel, seen_at)
        JOIN LATERAL (SELECT x.id, x.release, x.occurred_at FROM deployments x
          WHERE x.project_id = v.pid AND x.environment_id = v.eid AND x.release = v.rel AND x.occurred_at <= v.seen_at
            AND v.seen_at - x.occurred_at <= make_interval(mins => ${MARKER_MAX_MINUTES})
          ORDER BY x.occurred_at ASC, x.id ASC LIMIT 1) d ON true`);
      for (const r of res.rows as unknown as Array<{ gid: string; id: string; release: string; occurred_at: Date | string; seen_at: Date | string }>) {
        const occurred = new Date(r.occurred_at);
        out.set(r.gid, { deploymentId: r.id, release: r.release, occurredAt: occurred.toISOString(), minutesBefore: Math.floor((new Date(r.seen_at).getTime() - occurred.getTime()) / 60_000) });
      }
    }
    return out;
  }
}
