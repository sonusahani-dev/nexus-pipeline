import type { ReactNode } from 'react';
import Link from 'next/link';
import { DeploymentStatusBadge } from './deployment-table';

/** Shape of the correlator output (DeploymentCorrelator.suspects), serialized by the incidents API (task 3.11 places this card on the incident page). */
export interface SuspectView { deploymentId: string; release: string; status: string; serviceName: string | null; occurredAt: string; minutesBefore: number; reasons: string[] }

const REASONS: Record<string, string> = {
  deployed_before_signal: 'deployed shortly before the first signal', introduced_error_group: 'an error group first appeared in this release', release_matches_error_group: 'errors are still seen on this release',
  same_service: 'same service', project_wide: 'whole project', deployment_failed: 'the deployment failed', rolled_back: 'rolled back',
};

/** "Deployed N minutes before the first signal": association by time and release, not a proven cause. Text nodes only. */
export function DeploymentCard({ orgId, suspects, heading = 'Possibly related deployments', children }: { orgId: string; suspects: SuspectView[]; heading?: string; children?: (s: SuspectView) => ReactNode }) {
  if (suspects.length === 0) return null;
  return (
    <section aria-label="Recent deployments">
      <h3>{heading}</h3>
      <p className="muted">Associated by time and release, not a proven cause.</p>
      <ul>
        {suspects.map((s) => (
          <li key={s.deploymentId}>
            <Link href={`/orgs/${orgId}/deployments/${s.deploymentId}`}>{s.release}</Link> <DeploymentStatusBadge status={s.status} /> {s.serviceName ?? 'whole project'}: deployed {s.minutesBefore} minute{s.minutesBefore === 1 ? '' : 's'} before the first signal
            <div className="muted">{s.reasons.filter((r) => r !== 'deployed_before_signal').map((r) => REASONS[r] ?? r).join('; ')}</div>
            {children?.(s)}
          </li>
        ))}
      </ul>
    </section>
  );
}
