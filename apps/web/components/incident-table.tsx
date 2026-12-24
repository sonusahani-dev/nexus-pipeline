'use client';
import Link from 'next/link';
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from './ui';
import { timeAgo } from '../lib/format';
import { absoluteTime, type ListFilters } from '../app/orgs/[orgId]/incidents/logic';
import type { IncidentListItem, IncidentPage } from '../app/orgs/[orgId]/incidents/api';
import type { LoadMoreState } from '../app/actions/incidents';
import { IncidentTags, SeverityBadge, StatusBadge } from './incident-badges';

/** Rows only (pure, server renderable). Titles are user data: React text nodes, never HTML. */
export function IncidentRows({ orgId, items, projectNames, envNames, memberNames, now }: {
  orgId: string; items: IncidentListItem[]; projectNames: Record<string, string>; envNames: Record<string, string>; memberNames: Record<string, string>; now?: number;
}) {
  if (items.length === 0) return <div className="empty">No incidents match. Incidents open when a rule fires or an engineer creates one.</div>;
  return (
    <table>
      <thead><tr><th>#</th><th>Title</th><th>Status</th><th>Severity</th><th className="hide">Project / env</th><th className="hide">Assignee</th><th>Opened</th></tr></thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id}>
            <td>{i.number}</td>
            <td><Link className="title" href={`/orgs/${encodeURIComponent(orgId)}/incidents/${encodeURIComponent(i.id)}`}>{i.title}</Link> <IncidentTags reopened={i.reopened_count} suppressed={i.suppressed} /></td>
            <td><StatusBadge status={i.status} /></td>
            <td><SeverityBadge severity={i.severity} /></td>
            <td className="hide">{projectNames[i.project_id] ?? i.project_id.slice(0, 8)} / {envNames[i.environment_id] ?? i.environment_id.slice(0, 8)}</td>
            <td className="hide">{i.assignee_user_id ? (memberNames[i.assignee_user_id] ?? 'assigned') : <span className="muted">unassigned</span>}</td>
            <td><span title={absoluteTime(i.opened_at)}>{timeAgo(i.opened_at, now)}</span> <span className="muted">{absoluteTime(i.opened_at)}</span></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** First page from the server, then keyset "load more" through a server action. An optional 10 s poll (off by default) refreshes the server data. */
export function IncidentTable({ orgId, initial, filters, projectNames, envNames, memberNames, loadMore }: {
  orgId: string; initial: IncidentPage; filters: ListFilters; projectNames: Record<string, string>; envNames: Record<string, string>; memberNames: Record<string, string>;
  loadMore: (orgId: string, filters: ListFilters, cursor: string) => Promise<LoadMoreState>;
}) {
  const router = useRouter();
  const [items, setItems] = useState(initial.items);
  const [cursor, setCursor] = useState(initial.next_cursor);
  const [error, setError] = useState<string | undefined>();
  const [poll, setPoll] = useState(false);
  const [pending, start] = useTransition();
  useEffect(() => { setItems(initial.items); setCursor(initial.next_cursor); }, [initial]);
  useEffect(() => {
    if (!poll) return undefined;
    const t = setInterval(() => router.refresh(), 10_000);
    return () => clearInterval(t);
  }, [poll, router]);
  return (
    <>
      <div className="nx-toolbar">
        <Button type="button" variant="secondary" size="sm" onClick={() => router.refresh()}>Refresh</Button>
        <label className="nx-checkbox-label"><input type="checkbox" checked={poll} onChange={(e) => setPoll(e.target.checked)} /> Auto-refresh every 10 s</label>
      </div>
      <IncidentRows orgId={orgId} items={items} projectNames={projectNames} envNames={envNames} memberNames={memberNames} />
      {error && <div className="error" role="alert">{error}</div>}
      {cursor && (
        <p>
          <button type="button" disabled={pending} onClick={() => start(async () => {
            const r = await loadMore(orgId, filters, cursor);
            if (r.page) { setItems((cur) => [...cur, ...r.page!.items]); setCursor(r.page.next_cursor); setError(undefined); } else setError(r.error);
          })}>{pending ? 'Loading...' : 'Load more'}</button>
        </p>
      )}
    </>
  );
}
