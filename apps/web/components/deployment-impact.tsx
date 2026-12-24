import Link from 'next/link';
import type { DeploymentImpact, ImpactGroup } from '../app/orgs/[orgId]/deployments/api';
import { WINDOWS } from '../app/orgs/[orgId]/deployments/api';

const n = (v: number | null): string => (v === null ? 'n/a' : String(v));

function Groups({ orgId, title, groups }: { orgId: string; title: string; groups: ImpactGroup[] }) {
  return (
    <>
      <h3>{title} ({groups.length})</h3>
      {groups.length === 0 ? <div className="empty">None in this window.</div> : (
        <ul>{groups.map((g) => <li key={g.id}><Link href={`/orgs/${orgId}/errors/${g.id}`}>{g.type}</Link> <span className="muted">{g.title ?? ''} in {g.service}, first seen {g.firstSeenAt}</span></li>)}</ul>
      )}
    </>
  );
}

/** Impact panel: raw before/after counts, per-service counts, new and regressed groups, window selector. Wording: associated, not a proven cause. */
export function DeploymentImpactPanel({ orgId, deploymentId, impact }: { orgId: string; deploymentId: string; impact: DeploymentImpact }) {
  return (
    <section aria-label="Impact">
      <h2>Impact</h2>
      <p className="muted">Associated with this deployment by time and release, not a proven cause.</p>
      <p>Window:{' '}{WINDOWS.map((w) => (w === impact.windowMinutes ? <strong key={w}>{w} min </strong> : <span key={w}><Link href={`/orgs/${orgId}/deployments/${deploymentId}?window_minutes=${w}`}>{w} min</Link>{' '}</span>))}</p>
      {impact.eventsExpired && <div className="error" role="status">Error events for this period are past the 30 day retention: only group-level data is shown.</div>}
      {!impact.windows.afterComplete && <div className="muted" role="status">The after window is still open: counts will grow.</div>}
      <table>
        <thead><tr><th>Errors (error and fatal)</th><th style={{ textAlign: 'right' }}>Count</th></tr></thead>
        <tbody>
          <tr><td>Before ({impact.windows.before.from} to {impact.windows.before.to})</td><td className="num">{n(impact.errorBefore)}</td></tr>
          <tr><td>After ({impact.windows.after.from} to {impact.windows.after.to})</td><td className="num">{n(impact.errorAfter)}</td></tr>
          <tr><td>After, on this release</td><td className="num">{n(impact.errorAfterOnRelease)}</td></tr>
          <tr><td>After, still on the previous release</td><td className="num">{n(impact.errorAfterOnPreviousRelease)}</td></tr>
        </tbody>
      </table>
      {impact.byService && impact.byService.length > 0 && (
        <table>
          <thead><tr><th>Service</th><th style={{ textAlign: 'right' }}>Before</th><th style={{ textAlign: 'right' }}>After</th></tr></thead>
          <tbody>{impact.byService.map((s) => <tr key={s.serviceId}><td>{s.service}</td><td className="num">{s.before}</td><td className="num">{s.after}</td></tr>)}</tbody>
        </table>
      )}
      <Groups orgId={orgId} title="New error groups in this release" groups={impact.newGroups} />
      <Groups orgId={orgId} title="Regressed error groups" groups={impact.regressedGroups} />
    </section>
  );
}
