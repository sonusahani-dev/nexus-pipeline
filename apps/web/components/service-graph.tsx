import Link from 'next/link';
import type { DepEdge, GraphNode } from '../lib/dependencies-api';
import { DASH, NODE_H, NODE_W, describeEdge, edgeKind, layoutGraph } from '../lib/service-graph-layout';

const SEVERITY_COLOR: Record<string, string> = { critical: 'var(--severity-critical)', high: 'var(--severity-high)', medium: 'var(--severity-medium)', low: 'var(--severity-low)' };

/**
 * Service dependency graph as inline SVG (no chart library). Everything is a React text node: service names and notes come from telemetry and
 * users and are never interpreted as HTML. Solid line = declared, dashed = observed, dotted = trace co-occurrence (no direction, so no arrowhead).
 * Dismissed edges are hidden unless `showDismissed`. A text list below carries the same information for assistive technology.
 */
export function ServiceGraphView({ orgId, projectId, nodes, edges, showDismissed = false, selected }: {
  orgId: string; projectId: string; nodes: GraphNode[]; edges: DepEdge[]; showDismissed?: boolean; selected?: string;
}) {
  if (nodes.length === 0) return <div className="empty">No services yet. Services appear when telemetry arrives.</div>;
  const layout = layoutGraph(nodes.map((n) => ({ id: n.service_id, name: n.name })), edges.map((e) => ({ id: e.id, source: e.source_service_id, target: e.target_service_id, directed: e.directed })));
  const pos = new Map(layout.nodes.map((n) => [n.id, n]));
  const name = new Map(nodes.map((n) => [n.service_id, n.name]));
  const health = new Map(nodes.map((n) => [n.service_id, n.open_incidents]));
  const shown = edges.filter((e) => (showDismissed || e.status !== 'dismissed') && pos.has(e.source_service_id) && pos.has(e.target_service_id));
  const base = `/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/services`;
  return (
    <div className="service-graph">
      <svg role="img" aria-label={`Service dependency graph with ${nodes.length} services and ${shown.length} dependencies`} viewBox={`0 0 ${layout.width} ${layout.height}`} width="100%" style={{ maxWidth: layout.width }}>
        <defs>
          <marker id="dep-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" /></marker>
        </defs>
        {shown.map((e) => {
          const a = pos.get(e.source_service_id)!;
          const b = pos.get(e.target_service_id)!;
          const kind = edgeKind(e);
          const down = b.y >= a.y;
          const x1 = a.x + NODE_W / 2; const y1 = a.y + (down ? NODE_H : 0);
          const x2 = b.x + NODE_W / 2; const y2 = b.y + (down ? 0 : NODE_H);
          return (
            <line key={e.id} data-edge={e.id} data-kind={kind} data-status={e.status} x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor"
              strokeWidth={e.effective ? 2 : 1} strokeDasharray={DASH[kind]} opacity={e.status === 'dismissed' ? 0.35 : e.effective ? 1 : 0.6}
              {...(e.directed ? { markerEnd: 'url(#dep-arrow)' } : {})}>
              <title>{describeEdge(e, name.get(e.source_service_id) ?? '?', name.get(e.target_service_id) ?? '?')}</title>
            </line>
          );
        })}
        {layout.nodes.map((n) => {
          const h = health.get(n.id);
          const open = h && h.count > 0;
          return (
            <g key={n.id} data-node={n.id} transform={`translate(${n.x} ${n.y})`}>
              <rect width={NODE_W} height={NODE_H} rx={6} fill="none" stroke={open ? SEVERITY_COLOR[h!.max_severity ?? 'low'] : 'currentColor'} strokeWidth={n.id === selected ? 3 : 1.5} />
              <a href={`${base}?service=${encodeURIComponent(n.id)}`}>
                <text x={NODE_W / 2} y={NODE_H / 2 + 4} textAnchor="middle" fontSize={13} fill="currentColor">{n.name.length > 18 ? `${n.name.slice(0, 17)}...` : n.name}</text>
              </a>
              {open && <text x={NODE_W - 6} y={12} textAnchor="end" fontSize={10} fill={SEVERITY_COLOR[h!.max_severity ?? 'low']}>{h!.count} open</text>}
            </g>
          );
        })}
      </svg>
      <p className="muted" aria-hidden="true">Solid: declared. Dashed: observed (peer.service). Dotted: seen together in traces (direction unknown). Thick: effective.</p>
      <ul className="sr-list" aria-label="Dependencies as text">
        {shown.length === 0 && <li>No dependencies.</li>}
        {shown.map((e) => <li key={e.id}>{describeEdge(e, name.get(e.source_service_id) ?? '?', name.get(e.target_service_id) ?? '?')}</li>)}
      </ul>
      <p>
        <Link href={showDismissed ? base : `${base}?dismissed=1`}>{showDismissed ? 'Hide dismissed dependencies' : `Show dismissed dependencies (${edges.filter((e) => e.status === 'dismissed').length})`}</Link>
      </p>
    </div>
  );
}
