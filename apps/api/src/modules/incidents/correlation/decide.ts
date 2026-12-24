import { DEPENDENCY_CORRELATION_WINDOW_S, TRACE_CORRELATION_WINDOW_S, severityRank, type Severity } from '@nexus/shared';

/**
 * PURE part of the correlator (plan A3.3, correlator_version 1). No I/O, no clock, no randomness: a decision is a function of the rows the DB part read in
 * one transaction plus the constants of packages/shared/src/incidents.ts. Every input is re-sorted here, so the result never depends on row order.
 * Time proximity is NOT an input: it never attaches anything (it only feeds the read-time "possibly related" suggestions).
 */
export const CORRELATOR_VERSION = 1;

export interface CandidateIncident { id: string; number: number; severity: Severity }
/** An ACTIVE link (removed_at IS NULL) of kind error_group from a candidate incident to a group, with that group's service and last event time. */
export interface LinkedGroup { linkId: string; incidentId: string; groupId: string; serviceId: string; lastSeenAt: Date }
export interface TraceEv { groupId: string; eventId: string; serviceId: string; traceId: string; occurredAt: Date }
export interface Edge { id: string; sourceServiceId: string; targetServiceId: string; directed: boolean; declared: boolean }

export interface TraceEvidence {
  trace_id: string; via_group_id: string; via_incident_link_id: string;
  events: Array<{ group_id: string; event_id: string; service_id: string; occurred_at: string }>; max_gap_seconds: number;
}
export interface DependencyEvidence {
  edge_id: string; edge_source: 'declared' | 'observed'; directed: boolean; direction: 'depends_on' | 'dependency_of' | null;
  anchor_group_id: string; anchor_service_id: string; group_service_id: string; group_first_event_at: string; anchor_last_event_at: string; gap_seconds: number;
}
export type Decision =
  | { reason: 'same_trace'; correlator: 'same_trace'; incidentId: string; evidence: TraceEvidence }
  | { reason: 'dependency'; correlator: 'dependency'; incidentId: string; evidence: DependencyEvidence };

/** now - window <= t <= now (inclusive at both ends: a gap of exactly the window correlates, one millisecond more does not). */
export const inWindow = (t: Date, now: Date, windowS: number): boolean => t.getTime() <= now.getTime() && now.getTime() - t.getTime() <= windowS * 1000;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Highest severity first, then lowest incident number (plan tie-break). */
export const compareIncidents = (a: CandidateIncident, b: CandidateIncident): number => severityRank(b.severity) - severityRank(a.severity) || a.number - b.number || cmp(a.id, b.id);

interface Ranked<E> { incidentId: string; key: string; gapMs: number; evidence: E }
export type TraceMatch = Ranked<TraceEvidence>;
export type DependencyMatch = Ranked<DependencyEvidence>;

/** Sortable, total tie-break key: the smallest gap first, then the remaining identifiers. */
const rank = (gapMs: number, ...ids: string[]): string => [gapMs.toString().padStart(15, '0'), ...ids].join('|');

/** C1: per candidate incident, the best (smallest gap, then trace id, then event ids) pair of a subject event and an event of an ACTIVELY linked group sharing the trace id. */
export function matchTraces(a: { now: Date; subjectEvents: TraceEv[]; linked: LinkedGroup[]; otherEvents: TraceEv[] }): TraceMatch[] {
  const win = TRACE_CORRELATION_WINDOW_S;
  const subject = a.subjectEvents.filter((e) => inWindow(e.occurredAt, a.now, win));
  const byGroup = new Map<string, LinkedGroup[]>();
  for (const l of [...a.linked].sort((x, y) => cmp(x.linkId, y.linkId))) byGroup.set(l.groupId, [...(byGroup.get(l.groupId) ?? []), l]);
  const best = new Map<string, TraceMatch>();
  for (const o of a.otherEvents) {
    if (!inWindow(o.occurredAt, a.now, win)) continue;
    for (const link of byGroup.get(o.groupId) ?? []) {
      for (const s of subject) {
        if (s.traceId !== o.traceId || s.groupId === o.groupId) continue;
        const gapMs = Math.abs(s.occurredAt.getTime() - o.occurredAt.getTime());
        const key = rank(gapMs, s.traceId, s.eventId, o.eventId, link.linkId);
        const prev = best.get(link.incidentId);
        if (prev && prev.key <= key) continue;
        const evs = [s, o].sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime() || cmp(x.eventId, y.eventId));
        best.set(link.incidentId, {
          incidentId: link.incidentId, gapMs, key,
          evidence: {
            trace_id: s.traceId, via_group_id: o.groupId, via_incident_link_id: link.linkId,
            events: evs.map((e) => ({ group_id: e.groupId, event_id: e.eventId, service_id: e.serviceId, occurred_at: e.occurredAt.toISOString() })), max_gap_seconds: gapMs / 1000,
          },
        });
      }
    }
  }
  return [...best.values()];
}

export interface Anchor extends LinkedGroup { lastEventAt: Date }

/**
 * C2: the subject's service S is ADJACENT (one hop, either direction) over an effective edge to the service S' of an actively linked group A with
 * A.last_seen_at > now - 10 min; the subject has an event in the last 10 min (`firstEventAt` = its first event in that window, null when none) and
 * |firstEventAt - A.last_event| <= 10 min. S == S' is not an edge. A two-hop chain never matches (only direct edges are looked at).
 */
export function matchDependencies(a: { now: Date; subject: { groupId: string; serviceId: string; firstEventAt: Date | null }; anchors: Anchor[]; edges: Edge[] }): DependencyMatch[] {
  const win = DEPENDENCY_CORRELATION_WINDOW_S * 1000;
  const first = a.subject.firstEventAt;
  if (!first || !inWindow(first, a.now, DEPENDENCY_CORRELATION_WINDOW_S)) return [];
  const best = new Map<string, DependencyMatch>();
  const edges = [...a.edges].sort((x, y) => Number(y.declared) - Number(x.declared) || cmp(x.id, y.id));
  for (const anchor of a.anchors) {
    if (anchor.groupId === a.subject.groupId || anchor.serviceId === a.subject.serviceId) continue;
    if (!(anchor.lastSeenAt.getTime() > a.now.getTime() - win)) continue;
    const gapMs = Math.abs(first.getTime() - anchor.lastEventAt.getTime());
    if (gapMs > win) continue;
    const edge = edges.find((e) => (e.sourceServiceId === a.subject.serviceId && e.targetServiceId === anchor.serviceId) || (e.sourceServiceId === anchor.serviceId && e.targetServiceId === a.subject.serviceId));
    if (!edge) continue;
    // Direction relative to the anchor: "source depends on target". Undirected (co-occurrence) edges carry no direction and none is assumed.
    const direction = !edge.directed ? null : edge.sourceServiceId === anchor.serviceId ? 'depends_on' : 'dependency_of';
    const key = rank(gapMs, anchor.groupId, anchor.linkId);
    const prev = best.get(anchor.incidentId);
    if (prev && prev.key <= key) continue;
    best.set(anchor.incidentId, {
      incidentId: anchor.incidentId, gapMs, key,
      evidence: {
        edge_id: edge.id, edge_source: edge.declared ? 'declared' : 'observed', directed: edge.directed, direction, anchor_group_id: anchor.groupId, anchor_service_id: anchor.serviceId,
        group_service_id: a.subject.serviceId, group_first_event_at: first.toISOString(), anchor_last_event_at: anchor.lastEventAt.toISOString(), gap_seconds: gapMs / 1000,
      },
    });
  }
  return [...best.values()];
}

export interface DecideInput {
  now: Date; candidates: CandidateIncident[];
  subject: { groupId: string; serviceId: string; firstEventAt: Date | null };
  subjectEvents: TraceEv[]; otherEvents: TraceEv[]; linked: LinkedGroup[]; anchors: Anchor[]; edges: Edge[];
}

/** Precedence C1 (same trace) > C2 (dependency); ties among matching incidents: highest severity, then lowest number. null = no correlation. */
export function decide(i: DecideInput): Decision | null {
  const cand = new Map(i.candidates.map((c) => [c.id, c]));
  const usable = (id: string) => cand.has(id);
  const byIncident = (x: { incidentId: string }, y: { incidentId: string }) => compareIncidents(cand.get(x.incidentId)!, cand.get(y.incidentId)!);
  const traces = matchTraces({ now: i.now, subjectEvents: i.subjectEvents, linked: i.linked.filter((l) => usable(l.incidentId)), otherEvents: i.otherEvents });
  if (traces.length > 0) {
    const m = traces.sort(byIncident)[0]!;
    return { reason: 'same_trace', correlator: 'same_trace', incidentId: m.incidentId, evidence: m.evidence };
  }
  const deps = matchDependencies({ now: i.now, subject: i.subject, anchors: i.anchors.filter((x) => usable(x.incidentId)), edges: i.edges });
  if (deps.length > 0) {
    const m = deps.sort(byIncident)[0]!;
    return { reason: 'dependency', correlator: 'dependency', incidentId: m.incidentId, evidence: m.evidence };
  }
  return null;
}
