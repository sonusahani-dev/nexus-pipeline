import type { ReactNode } from 'react';
import { ActionForm } from './action-form';
import type { DepEdge, GraphNode } from '../lib/dependencies-api';
import { Input, Select } from './ui';
import type { FormAction } from '../lib/form-state';
import { timeAgo } from '../lib/format';
import { can, type Role } from '../lib/rbac';

export interface EdgeActions { declare: FormAction; dismiss: FormAction; restore: FormAction; remove: FormAction }

const hidden = (orgId: string, projectId: string, depId?: string): ReactNode => (
  <>
    <input type="hidden" name="orgId" value={orgId} />
    <input type="hidden" name="projectId" value={projectId} />
    {depId && <input type="hidden" name="depId" value={depId} />}
  </>
);

/** Service list with open-incident badge. */
export function ServiceList({ nodes, now }: { nodes: GraphNode[]; now?: number }) {
  if (nodes.length === 0) return null;
  return (
    <table>
      <thead><tr><th>Service</th><th>Open incidents</th><th>Last error</th></tr></thead>
      <tbody>
        {[...nodes].sort((a, b) => (a.name < b.name ? -1 : 1)).map((n) => (
          <tr key={n.service_id}>
            <td><span className="title">{n.name}</span></td>
            <td>{n.open_incidents.count > 0 ? <span className="pill" data-severity={n.open_incidents.max_severity ?? ''}>{n.open_incidents.count} open{n.open_incidents.max_severity ? ` (${n.open_incidents.max_severity})` : ''}</span> : <span className="muted">none</span>}</td>
            <td>{n.last_error_at ? <span title={n.last_error_at}>{timeAgo(n.last_error_at, now)}</span> : <span className="muted">no errors</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Edge table with provenance (declared / observed counts / last evidence samples) and, for roles holding project.manage ONLY, the Dismiss / Restore /
 * Remove declaration controls. The controls are hidden for everyone else; the API enforces the permission regardless (lib/rbac only hides).
 */
export function EdgeTable({ orgId, projectId, nodes, edges, role, actions, showDismissed = false, now }: {
  orgId: string; projectId: string; nodes: GraphNode[]; edges: DepEdge[]; role: Role | undefined; actions: EdgeActions; showDismissed?: boolean; now?: number;
}) {
  const manage = !!role && can(role, 'project.manage');
  const name = new Map(nodes.map((n) => [n.service_id, n.name]));
  const rows = edges.filter((e) => showDismissed || e.status !== 'dismissed');
  if (rows.length === 0) return <div className="empty">No dependencies yet. Declare one below, or send telemetry with a peer.service attribute or trace ids.</div>;
  return (
    <table>
      <thead><tr><th>Dependency</th><th>Provenance</th><th>Last evidence</th>{manage && <th>Actions</th>}</tr></thead>
      <tbody>
        {rows.map((e) => (
          <tr key={e.id} data-status={e.status}>
            <td>
              <span className="title">{name.get(e.source_service_id) ?? '?'}</span>{e.directed ? ' depends on ' : ' co-occurs with '}<span className="title">{name.get(e.target_service_id) ?? '?'}</span>
              <div className="muted">{e.status === 'dismissed' ? 'dismissed' : e.effective ? 'effective' : 'not yet effective'}</div>
            </td>
            <td>
              {e.declared && <div><span className="pill">declared</span>{e.declared_note ? ` ${e.declared_note}` : ''}</div>}
              {e.observed_count > 0 && <div><span className="pill">observed</span> {e.observed_count}x via {e.observed_via === 'trace_cooccurrence' ? 'trace co-occurrence' : 'peer.service'}</div>}
            </td>
            <td>
              {e.evidence.length === 0 ? <span className="muted">none</span> : (
                <ul>{e.evidence.map((s, i) => <li key={i} className="muted">{s.trace_id ? `trace ${s.trace_id}` : s.event_id ? `event ${s.event_id}` : s.via} {timeAgo(s.at, now)}</li>)}</ul>
              )}
            </td>
            {manage && (
              <td>
                {e.status === 'active' ? <ActionForm action={actions.dismiss} submit="Dismiss" inline>{hidden(orgId, projectId, e.id)}</ActionForm>
                  : <ActionForm action={actions.restore} submit="Restore" inline>{hidden(orgId, projectId, e.id)}</ActionForm>}
                {e.declared && <ActionForm action={actions.remove} submit="Remove declaration" inline danger>{hidden(orgId, projectId, e.id)}</ActionForm>}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Declare-a-dependency form: rendered ONLY for roles that hold project.manage. */
export function DependencyEditor({ orgId, projectId, nodes, role, action }: { orgId: string; projectId: string; nodes: GraphNode[]; role: Role | undefined; action: FormAction }) {
  if (!role || !can(role, 'project.manage')) return null;
  if (nodes.length < 2) return <p className="muted">At least two services are needed to declare a dependency.</p>;
  const options = [...nodes].sort((a, b) => (a.name < b.name ? -1 : 1)).map((n) => <option key={n.service_id} value={n.service_id}>{n.name}</option>);
  return (
    <section aria-label="Declare a dependency">
      <h2>Declare a dependency</h2>
      <ActionForm action={action} submit="Declare">
        {hidden(orgId, projectId)}
        <label>Service <Select name="source" aria-label="Dependent service" defaultValue={nodes[0]!.service_id}>{options}</Select></label>
        <span>depends on</span>
        <label>Service <Select name="target" aria-label="Depended-on service" defaultValue={nodes[1]!.service_id}>{options}</Select></label>
        <label>Note (optional) <Input name="note" maxLength={500} /></label>
      </ActionForm>
    </section>
  );
}
