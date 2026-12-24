// Deterministic layered layout for the service graph (plan A4.4): topological layers from DIRECTED edges, alphabetical within a layer. Pure functions, no DOM,
// no graph library. "source depends on target": dependents sit above what they depend on. Undirected (co-occurrence) edges carry no direction and never
// influence the layers. Cycles are broken deterministically (the edge that closes a cycle during an alphabetical DFS is ignored for layering only).

export interface LayoutNode { id: string; name: string }
export interface LayoutEdge { id: string; source: string; target: string; directed: boolean }
export interface PlacedNode extends LayoutNode { layer: number; x: number; y: number }
export interface Layout { nodes: PlacedNode[]; width: number; height: number; layers: string[][] }

export const NODE_W = 140;
export const NODE_H = 36;
export const GAP_X = 28;
export const GAP_Y = 64;
export const PAD = 16;

const byName = (a: LayoutNode, b: LayoutNode): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function layoutGraph(nodes: LayoutNode[], edges: LayoutEdge[]): Layout {
  const sorted = [...nodes].sort(byName);
  const ids = new Set(sorted.map((n) => n.id));
  const rank = new Map(sorted.map((n, i) => [n.id, i]));
  const out = new Map<string, string[]>(sorted.map((n) => [n.id, []]));
  for (const e of edges) {
    if (!e.directed || e.source === e.target || !ids.has(e.source) || !ids.has(e.target)) continue;
    out.get(e.source)!.push(e.target);
  }
  for (const list of out.values()) list.sort((a, b) => rank.get(a)! - rank.get(b)!);

  // Break cycles: DFS in alphabetical order, ignore edges to nodes on the current stack.
  const state = new Map<string, 1 | 2>();
  const dag = new Map<string, string[]>(sorted.map((n) => [n.id, []]));
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const t of out.get(id)!) {
      const st = state.get(t);
      if (st === 1) continue; // back edge: ignored for layering
      dag.get(id)!.push(t);
      if (st === undefined) visit(t);
    }
    state.set(id, 2);
  };
  for (const n of sorted) if (!state.has(n.id)) visit(n.id);

  // Longest-path layering: a target is always below every service that depends on it.
  const layer = new Map<string, number>(sorted.map((n) => [n.id, 0]));
  const order: string[] = [];
  const mark = new Set<string>();
  const topo = (id: string): void => {
    if (mark.has(id)) return;
    mark.add(id);
    for (const t of dag.get(id)!) topo(t);
    order.push(id);
  };
  for (const n of sorted) topo(n.id);
  for (const id of [...order].reverse()) for (const t of dag.get(id)!) layer.set(t, Math.max(layer.get(t)!, layer.get(id)! + 1));

  const depth = sorted.reduce((m, n) => Math.max(m, layer.get(n.id)!), 0);
  const layers: string[][] = Array.from({ length: sorted.length ? depth + 1 : 0 }, () => []);
  for (const n of sorted) layers[layer.get(n.id)!]!.push(n.id); // `sorted` is alphabetical: so is every layer
  const widest = layers.reduce((m, l) => Math.max(m, l.length), 0);
  const width = widest ? widest * NODE_W + (widest - 1) * GAP_X + PAD * 2 : PAD * 2;
  const height = layers.length ? layers.length * NODE_H + (layers.length - 1) * GAP_Y + PAD * 2 : PAD * 2;
  const nameOf = new Map(sorted.map((n) => [n.id, n.name]));
  const placed: PlacedNode[] = [];
  layers.forEach((row, li) => {
    const rowW = row.length * NODE_W + (row.length - 1) * GAP_X;
    const x0 = PAD + (width - PAD * 2 - rowW) / 2;
    row.forEach((id, i) => placed.push({ id, name: nameOf.get(id)!, layer: li, x: Math.round(x0 + i * (NODE_W + GAP_X)), y: PAD + li * (NODE_H + GAP_Y) }));
  });
  return { nodes: placed, width: Math.round(width), height: Math.round(height), layers };
}

export type EdgeKind = 'declared' | 'observed' | 'cooccurrence';
export interface StyledEdge { declared: boolean; directed: boolean }
/** solid = declared (also when observed too), dashed = observed directed, dotted = co-occurrence (undirected). */
export const edgeKind = (e: StyledEdge): EdgeKind => (e.declared ? 'declared' : e.directed ? 'observed' : 'cooccurrence');
export const DASH: Record<EdgeKind, string | undefined> = { declared: undefined, observed: '6 4', cooccurrence: '2 4' };

/** One-line description used by the accessible list fallback and tooltips. */
export function describeEdge(e: { declared: boolean; directed: boolean; status: string; effective: boolean; observed_count: number; observed_via: string | null }, source: string, target: string): string {
  const rel = e.directed ? `${source} depends on ${target}` : `${source} and ${target} appear together in traces (direction unknown)`;
  const prov = [e.declared ? 'declared' : null, e.observed_count > 0 ? `observed ${e.observed_count}x via ${e.observed_via === 'trace_cooccurrence' ? 'trace co-occurrence' : 'peer.service'}` : null].filter(Boolean).join(', ');
  return `${rel} (${prov}; ${e.status === 'dismissed' ? 'dismissed' : e.effective ? 'effective' : 'not yet effective'})`;
}
