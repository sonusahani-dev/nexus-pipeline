import Link from 'next/link';
import { can, type Role } from '../lib/rbac';
import { timeAgo } from '../lib/format';
import { conditionSummary, environmentSummary, type RuleDto } from '../app/orgs/[orgId]/rules/form-logic';

/** Rules table. Everything is rendered as React text nodes (rule names and descriptions are user data, never HTML). */
export function RuleList({ orgId, items, role, projectNames, envNames, now }: {
  orgId: string; items: RuleDto[]; role: Role | undefined; projectNames: Record<string, string>; envNames: Record<string, string>; now?: number;
}) {
  const canManage = !!role && can(role, 'rule.manage');
  if (items.length === 0) {
    return <div className="empty">No rules yet.{canManage ? ' Create one to open incidents when something goes wrong.' : ' An admin can create rules.'}</div>;
  }
  return (
    <table>
      <thead>
        <tr><th>Name</th><th className="hide">Project</th><th className="hide">Environments</th><th>Condition</th><th>Severity</th><th>Enabled</th><th>State</th><th className="hide">Last fired</th></tr>
      </thead>
      <tbody>
        {items.map((r) => (
          <tr key={r.id}>
            <td><Link className="title" href={`/orgs/${orgId}/rules/${r.id}`}>{r.name}</Link>{r.service_id && <div className="muted">one service</div>}</td>
            <td className="hide">{projectNames[r.project_id] ?? r.project_id.slice(0, 8)}</td>
            <td className="hide">{environmentSummary(r.environment_ids, envNames)}</td>
            <td>{conditionSummary(r.condition_type, r.params, r.window_seconds)}</td>
            <td><span className="pill">{r.severity}</span></td>
            <td>{r.enabled ? 'On' : <span className="muted">Off</span>}</td>
            <td>{r.state === 'firing' ? <strong>firing</strong> : r.state ?? 'ok'}</td>
            <td className="hide muted">{r.last_fired_at ? timeAgo(r.last_fired_at, now) : 'never'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
