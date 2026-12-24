import Link from 'next/link';
import type { ErrorGroup } from '../lib/api';
import { timeAgo } from '../lib/format';

/** Everything below is rendered as React text nodes: telemetry content is never interpreted as HTML. */
export function ErrorsTable({ orgId, items, now }: { orgId: string; items: ErrorGroup[]; now?: number }) {
  if (items.length === 0) return <div className="empty">No errors yet. Send one with the Node SDK and it will appear here.</div>;
  return (
    <table>
      <thead>
        <tr><th>Error</th><th className="hide">Service</th><th className="hide">Env</th><th className="hide">First seen in</th><th>Last seen</th><th style={{ textAlign: 'right' }}>Events</th></tr>
      </thead>
      <tbody>
        {items.map((g) => (
          <tr key={g.id}>
            <td>
              <Link className="title" href={`/orgs/${orgId}/errors/${g.id}`}>{g.type}</Link>
              <div className="title">{g.title}</div>
              {g.culprit && <div className="muted">{g.culprit}</div>}
            </td>
            <td className="hide">{g.service}</td>
            <td className="hide"><span className="pill">{g.environment}</span></td>
            <td className="hide">{g.firstSeenRelease ? <span className="pill" title={g.lastSeenRelease && g.lastSeenRelease !== g.firstSeenRelease ? `latest release ${g.lastSeenRelease}` : undefined}>{g.firstSeenRelease}</span> : <span className="muted">unknown</span>}</td>
            <td title={g.lastSeenAt}>{timeAgo(g.lastSeenAt, now)}</td>
            <td className="num">{g.occurrenceCount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
