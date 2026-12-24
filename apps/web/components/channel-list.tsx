import Link from 'next/link';
import { can, type Role } from '../lib/rbac';
import { timeAgo } from '../lib/format';
import { DISABLED_REASON_LABEL, HEALTH_LABEL, routingSummary } from '../app/orgs/[orgId]/channels/form-logic';
import type { ChannelDto } from '../app/orgs/[orgId]/channels/api';

/**
 * Channels table. METADATA ONLY: the API never returns a webhook URL, secret or recipient list, so none can be rendered; the destination column shows the masked
 * hint (host or "N recipients"). Everything is a React text node (names are user data, never HTML).
 */
export function ChannelList({ orgId, items, role, projectNames, now }: { orgId: string; items: ChannelDto[]; role: Role | undefined; projectNames: Record<string, string>; now?: number }) {
  const manage = !!role && can(role, 'channel.manage');
  if (items.length === 0) {
    return <div className="empty">No notification channels yet.{manage ? ' Create one to be told when incidents open.' : ' An admin can create channels.'}</div>;
  }
  return (
    <table aria-label="Notification channels">
      <thead><tr><th>Name</th><th>Type</th><th className="hide">Destination</th><th className="hide">Routing</th><th>Health</th><th className="hide">Last success</th><th className="hide">Last failure</th></tr></thead>
      <tbody>
        {items.map((c) => (
          <tr key={c.id}>
            <td><Link className="title" href={`/orgs/${orgId}/channels/${c.id}`}>{c.name}</Link></td>
            <td>{c.type}</td>
            <td className="hide muted">{c.display_hint}</td>
            <td className="hide muted">{routingSummary(c, projectNames)}</td>
            <td><span className="pill" data-health={c.health}>{HEALTH_LABEL[c.health] ?? c.health}</span>{!c.enabled && c.disabled_reason && <div className="muted">{DISABLED_REASON_LABEL[c.disabled_reason] ?? c.disabled_reason}</div>}</td>
            <td className="hide muted">{c.last_success_at ? timeAgo(c.last_success_at, now) : 'never'}</td>
            <td className="hide muted">{c.last_failure_at ? timeAgo(c.last_failure_at, now) : 'never'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
