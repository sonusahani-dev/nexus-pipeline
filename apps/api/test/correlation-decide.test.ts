// Correlator, pure part (task 3.11, plan A3.3 / A3.9 items 2, 3, 5, 8): precedence, window boundaries, one hop, tie-breaks, determinism. No database.
import { describe, expect, it } from 'vitest';
import { DEPENDENCY_CORRELATION_WINDOW_S, TRACE_CORRELATION_WINDOW_S, type Severity } from '@nexus/shared';
import { decide, inWindow, matchDependencies, matchTraces, type Anchor, type CandidateIncident, type DecideInput, type Edge, type LinkedGroup, type TraceEv } from '../src/modules/incidents/correlation/decide.js';

const NOW = new Date('2026-11-19T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() - ms);
const S = 1000; const MIN = 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T1 = 'a'.repeat(32); const T2 = 'b'.repeat(32);

const cand = (n: number, severity: Severity = 'high'): CandidateIncident => ({ id: id(1000 + n), number: n, severity });
const linked = (incident: CandidateIncident, group: number, service: number, lastSeenMsAgo = 1 * MIN): LinkedGroup => ({ linkId: id(2000 + group), incidentId: incident.id, groupId: id(group), serviceId: id(service), lastSeenAt: at(lastSeenMsAgo) });
const ev = (group: number, service: number, msAgo: number, trace = T1, n = group * 10): TraceEv => ({ groupId: id(group), eventId: id(3000 + n), serviceId: id(service), traceId: trace, occurredAt: at(msAgo) });
const anchor = (l: LinkedGroup): Anchor => ({ ...l, lastEventAt: l.lastSeenAt });
const edge = (n: number, source: number, target: number, o: Partial<Edge> = {}): Edge => ({ id: id(4000 + n), sourceServiceId: id(source), targetServiceId: id(target), directed: true, declared: true, ...o });

const SUBJECT = { groupId: id(1), serviceId: id(11) };

describe('window boundaries are exact and inclusive', () => {
  it('inWindow: exactly the window correlates, one millisecond more does not, the future never does', () => {
    expect(inWindow(at(TRACE_CORRELATION_WINDOW_S * 1000), NOW, TRACE_CORRELATION_WINDOW_S)).toBe(true);
    expect(inWindow(at(TRACE_CORRELATION_WINDOW_S * 1000 + 1), NOW, TRACE_CORRELATION_WINDOW_S)).toBe(false);
    expect(inWindow(new Date(NOW.getTime() + 1), NOW, TRACE_CORRELATION_WINDOW_S)).toBe(false);
  });

  it('C1: an anchor event 14 min ago correlates, exactly 15 min correlates, 15 min + 1 ms and 16 min do not', () => {
    const i = cand(1); const l = linked(i, 2, 12);
    const run = (msAgo: number) => matchTraces({ now: NOW, subjectEvents: [ev(1, 11, 1 * S)], linked: [l], otherEvents: [ev(2, 12, msAgo)] });
    expect(run(14 * MIN)).toHaveLength(1);
    expect(run(15 * MIN)).toHaveLength(1);
    expect(run(15 * MIN + 1)).toHaveLength(0);
    expect(run(16 * MIN)).toHaveLength(0);
    // the subject's own event obeys the same window
    expect(matchTraces({ now: NOW, subjectEvents: [ev(1, 11, 15 * MIN + 1)], linked: [l], otherEvents: [ev(2, 12, 1 * S)] })).toHaveLength(0);
  });

  it('C1: a trace without an anchor event, a different trace id, or the same group on both sides never matches', () => {
    const i = cand(1); const l = linked(i, 2, 12);
    expect(matchTraces({ now: NOW, subjectEvents: [ev(1, 11, S)], linked: [l], otherEvents: [] })).toHaveLength(0);
    expect(matchTraces({ now: NOW, subjectEvents: [ev(1, 11, S, T1)], linked: [l], otherEvents: [ev(2, 12, S, T2)] })).toHaveLength(0);
    expect(matchTraces({ now: NOW, subjectEvents: [ev(2, 12, S)], linked: [l], otherEvents: [ev(2, 12, S, T1, 99)] })).toHaveLength(0);
    // an event of a group that is NOT linked to a candidate does not anchor anything
    expect(matchTraces({ now: NOW, subjectEvents: [ev(1, 11, S)], linked: [l], otherEvents: [ev(3, 12, S)] })).toHaveLength(0);
  });

  it('C2: anchor last seen 9:59 ago qualifies, exactly 10:00 does not (strict), and the first-event gap of exactly 10 min qualifies while 10 min + 1 ms does not', () => {
    const i = cand(1);
    const run = (anchorSeenMsAgo: number, firstMsAgo: number, anchorEventMsAgo = anchorSeenMsAgo) => {
      const l = { ...linked(i, 2, 12, anchorSeenMsAgo) };
      return matchDependencies({ now: NOW, subject: { ...SUBJECT, firstEventAt: at(firstMsAgo) }, anchors: [{ ...l, lastEventAt: at(anchorEventMsAgo) }], edges: [edge(1, 11, 12)] });
    };
    expect(run(10 * MIN - 1, 1 * MIN)).toHaveLength(1);
    expect(run(10 * MIN, 1 * MIN)).toHaveLength(0);
    // gap = |first - last event| (anchor stays recent by last_seen_at, its last event is older)
    expect(run(1 * MIN, 1 * MIN, 1 * MIN)).toHaveLength(1);
    const gap = (g: number) => matchDependencies({ now: NOW, subject: { ...SUBJECT, firstEventAt: at(1 * MIN) }, anchors: [{ ...linked(i, 2, 12, 1 * MIN), lastEventAt: at(1 * MIN + g) }], edges: [edge(1, 11, 12)] });
    expect(gap(DEPENDENCY_CORRELATION_WINDOW_S * 1000)).toHaveLength(1);
    expect(gap(DEPENDENCY_CORRELATION_WINDOW_S * 1000 + 1)).toHaveLength(0);
    // the subject must itself have an event in the last 10 minutes
    expect(run(1 * MIN, 10 * MIN)).toHaveLength(1);
    expect(run(1 * MIN, 10 * MIN + 1)).toHaveLength(0);
    expect(matchDependencies({ now: NOW, subject: { ...SUBJECT, firstEventAt: null }, anchors: [anchor(linked(i, 2, 12))], edges: [edge(1, 11, 12)] })).toHaveLength(0);
  });
});

describe('dependency: one hop only, direction, provenance', () => {
  const i = cand(1);
  const base = { now: NOW, subject: { ...SUBJECT, firstEventAt: at(30 * S) } };
  it('a direct edge in either direction matches and records the direction relative to the anchor', () => {
    const a = anchor(linked(i, 2, 12));
    const subjectDependsOnAnchor = matchDependencies({ ...base, anchors: [a], edges: [edge(1, 11, 12)] });
    expect(subjectDependsOnAnchor[0]!.evidence).toMatchObject({ edge_id: id(4001), edge_source: 'declared', directed: true, direction: 'dependency_of', anchor_group_id: id(2), anchor_service_id: id(12), group_service_id: id(11), gap_seconds: 30 });
    const anchorDependsOnSubject = matchDependencies({ ...base, anchors: [a], edges: [edge(1, 12, 11)] });
    expect(anchorDependsOnSubject[0]!.evidence.direction).toBe('depends_on');
    const undirected = matchDependencies({ ...base, anchors: [a], edges: [edge(1, 11, 12, { directed: false, declared: false })] });
    expect(undirected[0]!.evidence).toMatchObject({ directed: false, direction: null, edge_source: 'observed' });
  });

  it('a two-hop chain (subject -> middle -> anchor), an unrelated edge, or the same service never matches', () => {
    const a = anchor(linked(i, 2, 13));
    expect(matchDependencies({ ...base, anchors: [a], edges: [edge(1, 11, 12), edge(2, 12, 13)] })).toHaveLength(0);
    expect(matchDependencies({ ...base, anchors: [a], edges: [edge(3, 14, 15)] })).toHaveLength(0);
    expect(matchDependencies({ ...base, anchors: [anchor(linked(i, 2, 11))], edges: [edge(1, 11, 12)] })).toHaveLength(0);
  });

  it('declared edge is preferred over an observed one between the same two services (deterministic edge choice)', () => {
    const a = anchor(linked(i, 2, 12));
    const m = matchDependencies({ ...base, anchors: [a], edges: [edge(1, 12, 11, { declared: false }), edge(2, 11, 12, { declared: true })] });
    expect(m[0]!.evidence.edge_id).toBe(id(4002));
  });
});

describe('precedence and tie-breaks (plan A3.9 item 5)', () => {
  const deps = (i1: CandidateIncident, i2: CandidateIncident, i3: CandidateIncident): Omit<DecideInput, 'candidates'> => {
    const l1 = linked(i1, 21, 12); const l2 = linked(i2, 22, 12); const l3 = linked(i3, 23, 12);
    return { now: NOW, subject: { ...SUBJECT, firstEventAt: at(30 * S) }, subjectEvents: [], otherEvents: [], linked: [l1, l2, l3], anchors: [l1, l2, l3].map(anchor), edges: [edge(1, 11, 12)] };
  };

  it('same trace beats dependency even when the dependency incident is more severe and older', () => {
    const critical = cand(1, 'critical'); const low = cand(2, 'low');
    const lt = linked(low, 31, 13); const ld = linked(critical, 32, 12);
    const d = decide({
      now: NOW, candidates: [critical, low], subject: { ...SUBJECT, firstEventAt: at(30 * S) }, subjectEvents: [ev(1, 11, 5 * S)], otherEvents: [ev(31, 13, 4 * S)],
      linked: [lt, ld], anchors: [anchor(ld)], edges: [edge(1, 11, 12)],
    });
    expect(d).toMatchObject({ reason: 'same_trace', correlator: 'same_trace', incidentId: low.id });
  });

  it('with no trace the dependency decides', () => {
    const i1 = cand(1);
    const d = decide({ ...deps(i1, cand(2), cand(3)), candidates: [i1] });
    expect(d).toMatchObject({ reason: 'dependency', incidentId: i1.id });
  });

  it('golden: three matching incidents resolve to the highest severity, then the lowest number', () => {
    const a = cand(7, 'high'); const b = cand(3, 'critical'); const c = cand(2, 'critical');
    const d = decide({ ...deps(a, b, c), candidates: [a, b, c] });
    expect(d?.incidentId).toBe(c.id); // critical, number 2 (not 3, not the high one)
    const x = cand(9, 'medium'); const y = cand(4, 'medium'); const z = cand(5, 'low');
    expect(decide({ ...deps(x, y, z), candidates: [x, y, z] })?.incidentId).toBe(y.id);
  });

  it('time proximity alone never produces a decision: no trace and no edge means null, whatever the timestamps', () => {
    const i = cand(1); const l = linked(i, 2, 12, 1);
    expect(decide({ now: NOW, candidates: [i], subject: { ...SUBJECT, firstEventAt: at(1) }, subjectEvents: [], otherEvents: [], linked: [l], anchors: [anchor(l)], edges: [] })).toBeNull();
    expect(decide({ now: NOW, candidates: [i], subject: { ...SUBJECT, firstEventAt: at(1) }, subjectEvents: [ev(1, 11, 1, T1)], otherEvents: [ev(2, 12, 1, T2)], linked: [l], anchors: [anchor(l)], edges: [edge(1, 13, 14)] })).toBeNull();
  });

  it('a link that does not belong to a candidate incident (closed, stale, other environment) is never an anchor', () => {
    const i = cand(1); const foreign = cand(2);
    const l = linked(foreign, 2, 12);
    expect(decide({ now: NOW, candidates: [i], subject: { ...SUBJECT, firstEventAt: at(S) }, subjectEvents: [ev(1, 11, S)], otherEvents: [ev(2, 12, S)], linked: [l], anchors: [anchor(l)], edges: [edge(1, 11, 12)] })).toBeNull();
  });
});

describe('determinism: the decision does not depend on row order (plan A3.9 item 8)', () => {
  // Seeded LCG: reproducible, no dependency.
  const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const shuffle = <T>(xs: T[], r: () => number): T[] => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; } return a; };

  it('200 random worlds: the same inputs shuffled give a deep-equal decision', () => {
    const r = rng(42);
    const sev: Severity[] = ['low', 'medium', 'high', 'critical'];
    let decided = 0;
    for (let w = 0; w < 200; w++) {
      const incidents = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, k) => cand(k + 1, sev[Math.floor(r() * 4)]!));
      const links: LinkedGroup[] = []; const others: TraceEv[] = [];
      incidents.forEach((inc, k) => {
        for (let g = 0; g < 1 + Math.floor(r() * 3); g++) {
          const gid = 100 + k * 10 + g; const l = linked(inc, gid, 12 + Math.floor(r() * 3), Math.floor(r() * 12 * MIN));
          links.push(l);
          if (r() < 0.6) others.push(ev(gid, l.serviceId === id(12) ? 12 : 13, Math.floor(r() * 17 * MIN), r() < 0.7 ? T1 : T2, gid));
        }
      });
      const edges = [edge(1, 11, 12), edge(2, 14, 13, { declared: false, directed: false })].filter(() => r() < 0.8);
      const input: DecideInput = { now: NOW, candidates: incidents, subject: { ...SUBJECT, firstEventAt: r() < 0.9 ? at(Math.floor(r() * 12 * MIN)) : null }, subjectEvents: [ev(1, 11, Math.floor(r() * 16 * MIN), T1, 1), ev(1, 11, Math.floor(r() * 16 * MIN), T2, 2)], otherEvents: others, linked: links, anchors: links.map(anchor), edges };
      const first = decide(input);
      if (first) decided++;
      for (let k = 0; k < 3; k++) {
        const again = decide({ ...input, candidates: shuffle(input.candidates, r), otherEvents: shuffle(input.otherEvents, r), linked: shuffle(input.linked, r), anchors: shuffle(input.anchors, r), edges: shuffle(input.edges, r), subjectEvents: shuffle(input.subjectEvents, r) });
        expect(again).toEqual(first);
      }
    }
    expect(decided).toBeGreaterThan(40); // the worlds are not all empty
  });

  it('evidence content: trace evidence names the trace id, both events, the via group and link, and the gap', () => {
    const i = cand(1); const l = linked(i, 2, 12);
    const d = decide({ now: NOW, candidates: [i], subject: { ...SUBJECT, firstEventAt: null }, subjectEvents: [ev(1, 11, 5 * S, T1, 1)], otherEvents: [ev(2, 12, 8 * S, T1, 2)], linked: [l], anchors: [], edges: [] });
    expect(d).toEqual({
      reason: 'same_trace', correlator: 'same_trace', incidentId: i.id,
      evidence: {
        trace_id: T1, via_group_id: id(2), via_incident_link_id: l.linkId, max_gap_seconds: 3,
        events: [{ group_id: id(2), event_id: id(3002), service_id: id(12), occurred_at: at(8 * S).toISOString() }, { group_id: id(1), event_id: id(3001), service_id: id(11), occurred_at: at(5 * S).toISOString() }],
      },
    });
    expect(JSON.stringify(d)).not.toMatch(/message|attributes|stack/);
  });
});
