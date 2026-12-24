import Link from 'next/link';
import type { DeploymentItem } from '../app/orgs/[orgId]/deployments/api';
import { timeAgo } from '../lib/format';

/** Everything below is rendered as React text nodes: CI-provided content (release, repository, url) is never interpreted as HTML. */
const COLORS: Record<string, string> = { failed: 'var(--status-danger)', succeeded: 'var(--status-success)', rolled_back: 'var(--status-warning)', started: 'var(--muted)' };

export function DeploymentStatusBadge({ status }: { status: string }) {
  return <span className={`pill deployment-status deployment-status-${/^[a-z_]{1,20}$/.test(status) ? status : 'unknown'}`} style={{ color: COLORS[status] ?? 'var(--muted)' }}>{status.replace('_', ' ')}</span>;
}

/** A link target is only ever an absolute http(s) URL: anything else (javascript:, data:, relative) is shown as plain text, never as an href. */
export function safeHttpUrl(u: string | null | undefined): string | null {
  if (!u || u.length > 2048) return null;
  try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null; } catch { return null; }
}
export const shortSha = (sha: string | null): string | null => (sha ? sha.slice(0, 7) : null);

/** Where the commit is: built only when the repository itself is a safe http(s) URL and the sha is hex. */
export function commitLinkTarget(repository: string | null, sha: string | null): string | null {
  const base = safeHttpUrl(repository);
  if (!base || !sha || !/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  return `${base.replace(/\.git$/, '').replace(/\/+$/, '')}/commit/${sha.toLowerCase()}`;
}

export function DeploymentTable({ orgId, items, now }: { orgId: string; items: DeploymentItem[]; now?: number }) {
  if (items.length === 0) return <div className="empty">No deployments recorded yet. Send one from CI with POST /api/v1/ingest/deployments and it will appear here.</div>;
  return (
    <table>
      <thead>
        <tr><th>Time</th><th>Service</th><th>Release</th><th>Status</th><th className="hide">Env</th><th className="hide">Commit</th><th className="hide">CI</th></tr>
      </thead>
      <tbody>
        {items.map((d) => {
          const sha = shortSha(d.commitSha);
          const commit = commitLinkTarget(d.repository, d.commitSha);
          const ci = safeHttpUrl(d.url);
          return (
            <tr key={d.id}>
              <td title={d.occurredAt}>{timeAgo(d.occurredAt, now)}</td>
              <td>{d.service ?? 'whole project'}</td>
              <td><Link className="title" href={`/orgs/${orgId}/deployments/${d.id}`}>{d.release}</Link>{d.previousRelease && <div className="muted">from {d.previousRelease}</div>}</td>
              <td><DeploymentStatusBadge status={d.status} /></td>
              <td className="hide"><span className="pill">{d.environment}</span></td>
              <td className="hide">{sha ? (commit ? <a href={commit} rel="noopener noreferrer nofollow" target="_blank">{sha}</a> : <span>{sha}</span>) : <span className="muted">none</span>}</td>
              <td className="hide">{d.url ? (ci ? <a href={ci} rel="noopener noreferrer nofollow" target="_blank">run</a> : <span title="not an http(s) link">{d.url.slice(0, 60)}</span>) : <span className="muted">none</span>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
