import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { ServiceGraphView } from '../components/service-graph';
import { DependencyEditor, EdgeTable, ServiceList, type EdgeActions } from '../components/service-graph-panel';
import { DASH, GAP_X, GAP_Y, NODE_H, NODE_W, PAD, describeEdge, edgeKind, layoutGraph } from '../lib/service-graph-layout';
import type { DepEdge, GraphNode } from '../lib/dependencies-api';
import type { Role } from '../lib/rbac';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const node = (id: string, name: string, over: Partial<GraphNode> = {}): GraphNode => ({ service_id: id, name, first_seen_at: '2026-11-01T00:00:00Z', open_incidents: { count: 0, max_severity: null }, last_error_at: null, ...over });
const edge = (id: string, s: string, t: string, over: Partial<DepEdge> = {}): DepEdge => ({
  id, source_service_id: s, target_service_id: t, directed: true, declared: false, declared_note: null, declared_at: null, observed_count: 3, observed_first_at: null, observed_last_at: '2026-11-17T11:00:00Z',
  observed_via: 'peer_service_attr', status: 'active', dismissed_at: null, effective: true, evidence: [], ...over,
});
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const noop = async () => ({});
const actions: EdgeActions = { declare: noop, dismiss: noop, restore: noop, remove: noop };

describe('layout: deterministic layered placement', () => {
  const nodes = [{ id: 'c', name: 'checkout' }, { id: 'a', name: 'api' }, { id: 'p', name: 'payments' }, { id: 'd', name: 'db' }, { id: 'z', name: 'zeta' }];
  const edges = [
    { id: 'e1', source: 'a', target: 'c', directed: true }, { id: 'e2', source: 'c', target: 'p', directed: true }, { id: 'e3', source: 'p', target: 'd', directed: true },
    { id: 'e4', source: 'a', target: 'p', directed: true }, { id: 'e5', source: 'z', target: 'a', directed: false },
  ];

  it('same edges give the same coordinates, whatever the input order (snapshot)', () => {
    const one = layoutGraph(nodes, edges);
    const two = layoutGraph([...nodes].reverse(), [...edges].reverse());
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(one.layers).toEqual([['a', 'z'], ['c'], ['p'], ['d']]);
    expect(one.nodes.map((n) => [n.name, n.layer, n.x, n.y])).toMatchInlineSnapshot(`
      [
        [
          "api",
          0,
          16,
          16,
        ],
        [
          "zeta",
          0,
          184,
          16,
        ],
        [
          "checkout",
          1,
          100,
          116,
        ],
        [
          "payments",
          2,
          100,
          216,
        ],
        [
          "db",
          3,
          100,
          316,
        ],
      ]
    `);
    expect(one.width).toBe(2 * NODE_W + GAP_X + PAD * 2);
    expect(one.height).toBe(4 * NODE_H + 3 * GAP_Y + PAD * 2);
  });

  it('dependents are above their dependencies (longest path); undirected edges never influence layers', () => {
    const l = layoutGraph(nodes, edges);
    const layer = (id: string) => l.nodes.find((n) => n.id === id)!.layer;
    expect(layer('a')).toBeLessThan(layer('c'));
    expect(layer('c')).toBeLessThan(layer('p'));
    expect(layer('p')).toBeLessThan(layer('d'));
    expect(layer('z')).toBe(0); // only an undirected edge to api: stays a root
  });

  it('alphabetical within a layer', () => {
    const l = layoutGraph([{ id: '3', name: 'c' }, { id: '1', name: 'a' }, { id: '2', name: 'b' }], []);
    expect(l.layers).toEqual([['1', '2', '3']]);
    expect(l.nodes.map((n) => n.name)).toEqual(['a', 'b', 'c']);
  });

  it('cycles are broken deterministically and every node is placed exactly once', () => {
    const cyc = layoutGraph([{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }], [
      { id: '1', source: 'a', target: 'b', directed: true }, { id: '2', source: 'b', target: 'c', directed: true }, { id: '3', source: 'c', target: 'a', directed: true }, { id: '4', source: 'a', target: 'a', directed: true },
    ]);
    expect(cyc.nodes).toHaveLength(3);
    expect(cyc.layers).toEqual([['a'], ['b'], ['c']]);
    expect(JSON.stringify(layoutGraph([{ id: 'c', name: 'c' }, { id: 'b', name: 'b' }, { id: 'a', name: 'a' }], [])).length).toBeGreaterThan(0);
  });

  it('empty and edge-to-unknown-node inputs are safe', () => {
    expect(layoutGraph([], [])).toEqual({ nodes: [], width: PAD * 2, height: PAD * 2, layers: [] });
    expect(layoutGraph([{ id: 'a', name: 'a' }], [{ id: 'x', source: 'a', target: 'ghost', directed: true }]).nodes).toHaveLength(1);
  });

  it('edge kinds and dash styles: solid declared, dashed observed, dotted co-occurrence', () => {
    expect(edgeKind({ declared: true, directed: true })).toBe('declared');
    expect(edgeKind({ declared: true, directed: true })).toBe('declared');
    expect(edgeKind({ declared: false, directed: true })).toBe('observed');
    expect(edgeKind({ declared: false, directed: false })).toBe('cooccurrence');
    expect(DASH.declared).toBeUndefined();
    expect(DASH.observed).toBe('6 4');
    expect(DASH.cooccurrence).toBe('2 4');
  });
});

describe('graph rendering', () => {
  const nodes = [node('a', 'api', { open_incidents: { count: 2, max_severity: 'high' } }), node('p', 'payments'), node('d', 'db')];
  const edges = [
    edge('e1', 'a', 'p', { declared: true, observed_count: 0, observed_via: null, declared_note: 'checkout calls payments' }),
    edge('e2', 'p', 'd'),
    edge('e3', 'a', 'd', { directed: false, observed_via: 'trace_cooccurrence' }),
    edge('e4', 'd', 'a', { status: 'dismissed', effective: false }),
  ];
  const render = (over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ServiceGraphView, { orgId: 'o', projectId: 'p1', nodes, edges, ...over }));

  it('draws SVG lines with styling per kind, arrowheads only for directed edges, open-incident badge, links to the service detail', () => {
    const html = render();
    expect(html).toContain('<svg');
    expect(html).toMatch(/data-edge="e1" data-kind="declared"/);
    expect(html).toMatch(/data-edge="e2" data-kind="observed"[^>]*stroke-dasharray="6 4"/);
    expect(html).toMatch(/data-edge="e3" data-kind="cooccurrence"[^>]*stroke-dasharray="2 4"/);
    expect(html.match(/marker-end/g)).toHaveLength(2); // e1 and e2 only: co-occurrence has no direction
    expect(html).toContain('2 open');
    expect(html).toContain('/orgs/o/projects/p1/services?service=a');
  });

  it('dismissed edges are hidden behind a toggle', () => {
    expect(render()).not.toContain('data-edge="e4"');
    expect(render()).toContain('Show dismissed dependencies (1)');
    expect(render({ showDismissed: true })).toContain('data-edge="e4"');
    expect(render({ showDismissed: true })).toContain('Hide dismissed dependencies');
  });

  it('a11y list fallback carries the same information as text, including "direction unknown" for co-occurrence', () => {
    const html = render();
    expect(html).toContain('api depends on payments (declared; effective)');
    expect(html).toContain('payments depends on db (observed 3x via peer.service; effective)');
    expect(html).toContain('api and db appear together in traces (direction unknown)');
    expect(html).toContain('aria-label="Service dependency graph with 3 services and 3 dependencies"');
  });

  it('hostile service names are rendered as inert text (no element injection, also in tooltips and the list)', () => {
    const hostile = [node('x', XSS), node('y', 'ok')];
    const html = renderToStaticMarkup(createElement(ServiceGraphView, { orgId: 'o', projectId: 'p', nodes: hostile, edges: [edge('h', 'x', 'y')] }));
    const list = renderToStaticMarkup(createElement(ServiceList, { nodes: hostile, now: NOW }));
    for (const out of [html, list]) { expect(out).not.toContain('<script'); expect(out).not.toContain('<img'); expect(out).toContain('&lt;'); }
  });

  it('empty graph is explicit', () => {
    expect(renderToStaticMarkup(createElement(ServiceGraphView, { orgId: 'o', projectId: 'p', nodes: [], edges: [] }))).toContain('No services yet');
  });

  it('describeEdge states dismissed / not yet effective explicitly', () => {
    expect(describeEdge(edge('x', 'a', 'b', { effective: false, observed_count: 2 }), 'a', 'b')).toContain('not yet effective');
    expect(describeEdge(edge('x', 'a', 'b', { status: 'dismissed' }), 'a', 'b')).toContain('dismissed');
  });
});

describe('permission-based rendering (lib/rbac can())', () => {
  const nodes = [node('a', 'api'), node('p', 'payments')];
  const edges = [edge('e1', 'a', 'p', { declared: true, declared_note: 'n', evidence: [{ via: 'peer_service_attr', event_id: 'ev-1', at: '2026-11-17T11:59:00Z' }] }), edge('e2', 'p', 'a', { status: 'dismissed', effective: false })];
  const table = (role: Role | undefined) => renderToStaticMarkup(createElement(EdgeTable, { orgId: 'o', projectId: 'p1', nodes, edges, role, actions, showDismissed: true, now: NOW }));
  const editor = (role: Role | undefined) => renderToStaticMarkup(createElement(DependencyEditor, { orgId: 'o', projectId: 'p1', nodes, role, action: noop }));

  for (const role of ['admin', 'owner'] as Role[]) {
    it(`${role}: sees Dismiss / Restore / Remove declaration and the declare form`, () => {
      const t = table(role);
      expect(t).toContain('Dismiss');
      expect(t).toContain('Restore');
      expect(t).toContain('Remove declaration');
      expect(editor(role)).toContain('Declare a dependency');
      expect(editor(role)).toContain('name="source"');
    });
  }
  for (const role of ['viewer', 'engineer', undefined] as Array<Role | undefined>) {
    it(`${role ?? 'unknown role'}: read-only, no controls at all`, () => {
      const t = table(role);
      expect(t).not.toContain('Dismiss');
      expect(t).not.toContain('Restore');
      expect(t).not.toContain('Remove declaration');
      expect(t).not.toContain('<form');
      expect(t).not.toContain('<th>Actions</th>');
      expect(t).toContain('depends on');
      expect(editor(role)).toBe('');
    });
  }

  it('provenance and last evidence samples are shown to everyone (declared note, observed counts, event/trace ids with times)', () => {
    const t = table('viewer');
    expect(t).toContain('declared');
    expect(t).toContain('event ev-1');
    expect(t).toContain('1m ago');
    expect(renderToStaticMarkup(createElement(EdgeTable, { orgId: 'o', projectId: 'p', nodes, edges: [], role: 'viewer', actions }))).toContain('No dependencies yet');
  });

  it('the editor needs two services', () => {
    expect(renderToStaticMarkup(createElement(DependencyEditor, { orgId: 'o', projectId: 'p', nodes: [node('a', 'a')], role: 'admin', action: noop }))).toContain('At least two services');
  });
});
