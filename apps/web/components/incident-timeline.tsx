import { absoluteTime } from '../app/orgs/[orgId]/incidents/logic';
import { timeAgo } from '../lib/format';
import type { IncidentLink, TimelineEvent } from '../app/orgs/[orgId]/incidents/api';
import { deploymentsHref, errorGroupHref } from '../app/orgs/[orgId]/incidents/logic';
import Link from 'next/link';

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

/** Human text per event kind. Data values are interpolated as plain strings and rendered as text nodes. */
export function describeEvent(e: Pick<TimelineEvent, 'kind' | 'data'>): string {
  const d = e.data ?? {};
  switch (e.kind) {
    case 'created': return 'Incident opened';
    case 'status_changed': return `Status changed from ${str(d.from)} to ${str(d.to)}${d.resolution_type ? ` (${str(d.resolution_type)})` : ''}`;
    case 'reopened': return `Reopened${d.to ? ` to ${str(d.to)}` : ''}`;
    case 'severity_changed': return `Severity changed from ${str(d.from)} to ${str(d.to)}`;
    case 'assigned': return 'Assigned';
    case 'unassigned': return 'Unassigned';
    case 'title_changed': return `Title changed to "${str(d.to)}"`;
    case 'summary_changed': return 'Summary changed';
    case 'signal_recorded': return 'Another signal was attached';
    case 'condition_cleared': return 'The firing condition cleared';
    case 'link_attached': return 'Evidence linked';
    case 'link_detached': return 'Evidence link removed';
    case 'suppressed': return `Notifications suppressed${d.until ? ` until ${str(d.until)}` : ''}${d.reason ? `: ${str(d.reason)}` : ''}`;
    case 'unsuppressed': return 'Suppression removed';
    case 'comment_added': return 'Comment added';
    case 'comment_deleted': return d.by_moderator ? 'Comment removed by a moderator' : 'Comment deleted';
    case 'resolution_updated': return 'Resolution updated';
    case 'postmortem_saved': return 'Postmortem saved';
    default: return e.kind.replace(/_/g, ' ');
  }
}

export const actorLabel = (e: Pick<TimelineEvent, 'actor_type' | 'actor_name'>): string =>
  e.actor_type === 'user' ? (e.actor_name || 'User') : e.actor_type === 'rule' ? 'Rule' : 'System';

/** Append-only timeline, grouped by day (UTC). */
export function IncidentTimeline({ events, now }: { events: TimelineEvent[]; now?: number }) {
  if (events.length === 0) return <div className="empty">No events yet.</div>;
  const days = new Map<string, TimelineEvent[]>();
  for (const e of events) { const k = e.occurred_at.slice(0, 10); days.set(k, [...(days.get(k) ?? []), e]); }
  return (
    <div>
      {[...days.entries()].map(([day, list]) => (
        <section key={day}>
          <h3>{day}</h3>
          <ul>
            {list.map((e) => (
              <li key={e.id}>
                <span className="pill">{actorLabel(e)}</span> {describeEvent(e)}{' '}
                <span className="muted" title={absoluteTime(e.occurred_at)}>{timeAgo(e.occurred_at, now)} ({absoluteTime(e.occurred_at)})</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Evidence links: error groups link to the errors page, deployments to the deployments page (no per-deployment page yet); other kinds are text. */
export function IncidentLinks({ orgId, links }: { orgId: string; links: IncidentLink[] }) {
  if (links.length === 0) return <div className="empty">No linked evidence.</div>;
  return (
    <ul>
      {links.map((l) => (
        <li key={l.id}>
          <span className="pill">{l.kind.replace(/_/g, ' ')}</span>{' '}
          {l.kind === 'error_group' && l.ref_id ? <Link href={errorGroupHref(orgId, l.ref_id)}>{l.ref_text || l.ref_id}</Link>
            : l.kind === 'deployment' ? <Link href={l.ref_id ? `${deploymentsHref(orgId)}/${encodeURIComponent(l.ref_id)}` : deploymentsHref(orgId)}>{l.ref_text || l.ref_id || 'deployment'}</Link>
            : <span>{l.ref_text || l.ref_id}</span>}
          {l.reason && <div className="muted">{l.reason}</div>}
        </li>
      ))}
    </ul>
  );
}
