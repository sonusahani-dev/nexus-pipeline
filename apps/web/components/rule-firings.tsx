import Link from 'next/link';
import { timeAgo } from '../lib/format';
import type { Firing } from '../app/orgs/[orgId]/rules/api';

/** Firings of one rule (read-only; the API returns them newest first). */
export function RuleFirings({ orgId, items, envNames, now }: { orgId: string; items: Firing[]; envNames: Record<string, string>; now?: number }) {
  if (items.length === 0) return <div className="empty">This rule has not fired yet.</div>;
  return (
    <table aria-label="Firings">
      <thead><tr><th>When</th><th>Kind</th><th>Environment</th><th>Observed</th><th className="hide">Window</th><th>Incident</th></tr></thead>
      <tbody>
        {items.map((f) => (
          <tr key={f.id}>
            <td title={f.fired_at}>{timeAgo(f.fired_at, now)}</td>
            <td><span className="pill">{f.kind}</span></td>
            <td>{envNames[f.environment_id] ?? f.environment_id.slice(0, 8)}</td>
            <td className="num">{f.observed_value ?? '-'}</td>
            <td className="hide muted">{f.window_start && f.window_end ? `${f.window_start} to ${f.window_end}` : '-'}</td>
            <td>{f.incident_id ? <Link href={`/orgs/${orgId}/incidents/${f.incident_id}`}>open</Link> : <span className="muted">-</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
