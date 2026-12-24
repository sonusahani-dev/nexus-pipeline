import { sql } from 'drizzle-orm';
import { serviceDependencies, withTenant, type Db, type DependencyEvidenceSample } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import {
  INFERENCE_STATEMENT_TIMEOUT_MS, MAX_EDGES_PER_PROJECT, MAX_EVIDENCE_SAMPLES, MAX_GROUPS_PER_SERVICE, MAX_LOOKBACK_MS, MAX_SERVICES_PER_PROJECT,
  MAX_TRACES_PER_RUN, PEER_BUCKET_SECONDS,
} from './constants.js';

/**
 * Observed-edge inference (plan A4.5). Two sources, nothing else:
 *  (a) `peer.service` attribute on an error event: directed edge  event's service -> named peer. The peer is matched by EXACT name against the
 *      services of the SAME project (never auto-created), so an attribute can only ever name a service the tenant already has.
 *  (b) one trace id seen in more than one service within the window: undirected pair, stored canonically (smaller service id first).
 *      NO direction is ever guessed ("the first erroring service is the callee" is deliberately not a heuristic here).
 *
 * Idempotency: every edge carries a watermark (observed_last_at). A run counts only observations NEWER than the watermark of that edge and then
 * advances it, so replaying the same window changes nothing. Peer observations are counted once per (source, target) per minute bucket (flood cap)
 * and a bucket is never recounted once the watermark has reached its minute. Concurrent runs for one project serialize on a transaction-scoped
 * advisory lock (the loser skips: the winner already counted the same window).
 */

export interface PeerBucket { sourceServiceId: string; peerName: string; bucket: number; firstAt: Date; lastAt: Date; eventId: string }
export interface TraceFirstSeen { serviceId: string; traceId: string; firstAt: Date; eventId: string }
export interface ExistingEdge {
  sourceServiceId: string; targetServiceId: string; directed: boolean;
  observedLastAt: Date | null; observedFirstAt: Date | null; observedCount: number; evidence: DependencyEvidenceSample[];
}
export interface EdgeDelta {
  sourceServiceId: string; targetServiceId: string; directed: boolean; via: 'peer_service_attr' | 'trace_cooccurrence';
  count: number; firstAt: Date; lastAt: Date; samples: DependencyEvidenceSample[];
}

export const edgeKey = (src: string, tgt: string, directed: boolean): string => `${src}|${tgt}|${directed ? 'd' : 'u'}`;
const BUCKET_MS = PEER_BUCKET_SECONDS * 1000;
const bucketStart = (d: Date): number => Math.floor(d.getTime() / BUCKET_MS) * BUCKET_MS;
export const TRACE_ID_RE = /^[0-9a-f]{16,64}$/;

/** Pure planning step (unit-tested): turns aggregated observations plus the current watermarks into per-edge deltas. Deterministic. */
export function planObservations(input: { services: ReadonlyArray<{ id: string; name: string }>; peers: PeerBucket[]; traces: TraceFirstSeen[]; existing: ReadonlyMap<string, ExistingEdge> }): EdgeDelta[] {
  const byName = new Map(input.services.map((s) => [s.name, s.id]));
  const deltas = new Map<string, EdgeDelta>();

  // (a) peer.service
  const peerSorted = [...input.peers].sort((a, b) => a.bucket - b.bucket || a.sourceServiceId.localeCompare(b.sourceServiceId) || a.peerName.localeCompare(b.peerName));
  for (const p of peerSorted) {
    const target = byName.get(p.peerName);
    if (!target || target === p.sourceServiceId) continue; // unknown peer names create nothing; a self reference is not an edge
    const key = edgeKey(p.sourceServiceId, target, true);
    const w = input.existing.get(key)?.observedLastAt ?? null;
    if (w !== null && p.bucket * BUCKET_MS <= bucketStart(w)) continue; // already covered by the watermark
    const cur = deltas.get(key);
    const sample: DependencyEvidenceSample = { via: 'peer_service_attr', event_id: p.eventId, at: p.firstAt.toISOString() };
    if (cur) {
      cur.count += 1;
      if (p.firstAt < cur.firstAt) cur.firstAt = p.firstAt;
      if (p.lastAt > cur.lastAt) cur.lastAt = p.lastAt;
      cur.samples.push(sample);
    } else deltas.set(key, { sourceServiceId: p.sourceServiceId, targetServiceId: target, directed: true, via: 'peer_service_attr', count: 1, firstAt: p.firstAt, lastAt: p.lastAt, samples: [sample] });
  }

  // (b) trace co-occurrence: the observation time of a pair is the moment the trace first spanned both services (stable under later events)
  const perTrace = new Map<string, Map<string, TraceFirstSeen>>();
  for (const t of input.traces) {
    if (!TRACE_ID_RE.test(t.traceId)) continue;
    let m = perTrace.get(t.traceId);
    if (!m) perTrace.set(t.traceId, (m = new Map()));
    const prev = m.get(t.serviceId);
    if (!prev || t.firstAt < prev.firstAt) m.set(t.serviceId, t);
  }
  interface Cand { traceId: string; a: string; b: string; at: Date; eventId: string }
  const cands: Cand[] = [];
  for (const [traceId, m] of perTrace) {
    if (m.size < 2) continue;
    const ids = [...m.keys()].sort();
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const x = m.get(ids[i]!)!;
        const y = m.get(ids[j]!)!;
        const later = x.firstAt >= y.firstAt ? x : y;
        const w = input.existing.get(edgeKey(ids[i]!, ids[j]!, false))?.observedLastAt ?? null;
        if (w !== null && later.firstAt.getTime() <= w.getTime()) continue;
        cands.push({ traceId, a: ids[i]!, b: ids[j]!, at: later.firstAt, eventId: later.eventId });
      }
    }
  }
  cands.sort((x, y) => x.at.getTime() - y.at.getTime() || x.traceId.localeCompare(y.traceId) || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
  const taken = new Set<string>();
  for (const c of cands) {
    if (!taken.has(c.traceId)) {
      if (taken.size >= MAX_TRACES_PER_RUN) continue;
      taken.add(c.traceId);
    }
    const key = edgeKey(c.a, c.b, false);
    const sample: DependencyEvidenceSample = { via: 'trace_cooccurrence', trace_id: c.traceId, event_id: c.eventId, at: c.at.toISOString() };
    const cur = deltas.get(key);
    if (cur) {
      cur.count += 1;
      if (c.at < cur.firstAt) cur.firstAt = c.at;
      if (c.at > cur.lastAt) cur.lastAt = c.at;
      cur.samples.push(sample);
    } else deltas.set(key, { sourceServiceId: c.a, targetServiceId: c.b, directed: false, via: 'trace_cooccurrence', count: 1, firstAt: c.at, lastAt: c.at, samples: [sample] });
  }
  return [...deltas.values()].sort((x, y) => edgeKey(x.sourceServiceId, x.targetServiceId, x.directed).localeCompare(edgeKey(y.sourceServiceId, y.targetServiceId, y.directed)));
}

/** Keeps the newest MAX_EVIDENCE_SAMPLES samples (by time, then trace/event id), without duplicates. */
export function mergeEvidence(existing: DependencyEvidenceSample[], added: DependencyEvidenceSample[]): DependencyEvidenceSample[] {
  const seen = new Set<string>();
  const all: DependencyEvidenceSample[] = [];
  for (const s of [...existing, ...added]) {
    const k = `${s.via}|${s.trace_id ?? ''}|${s.event_id ?? ''}|${s.at}`;
    if (!seen.has(k)) { seen.add(k); all.push(s); }
  }
  all.sort((x, y) => x.at.localeCompare(y.at) || (x.trace_id ?? x.event_id ?? '').localeCompare(y.trace_id ?? y.event_id ?? ''));
  return all.slice(-MAX_EVIDENCE_SAMPLES);
}

export interface InferInput { organizationId: string; projectId: string; since: Date; until: Date }
export interface InferResult { skipped: 'locked' | null; services: number; edgesWritten: number; observationsCounted: number }

/** Clamps a requested lookback start into [until - 24h, until]. */
export const clampSince = (since: Date, until: Date): Date => new Date(Math.min(Math.max(since.getTime(), until.getTime() - MAX_LOOKBACK_MS), until.getTime()));

/** One bounded, idempotent inference run for one project. Runs entirely inside ONE tenant transaction of the worker role. */
export async function inferProjectDependencies(db: Db, input: InferInput): Promise<InferResult> {
  const since = clampSince(input.since, input.until).toISOString();
  const until = input.until.toISOString();
  return withTenant(db, input.organizationId, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${String(INFERENCE_STATEMENT_TIMEOUT_MS)}, true)`);
    const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`dep-infer:${input.organizationId}:${input.projectId}`}, 0)) as ok`);
    if ((lock.rows[0] as { ok: boolean }).ok !== true) return { skipped: 'locked' as const, services: 0, edgesWritten: 0, observationsCounted: 0 };

    const services = (await tx.execute(sql`select id, name from services where organization_id = ${input.organizationId} and project_id = ${input.projectId} order by id limit ${MAX_SERVICES_PER_PROJECT}`)).rows as Array<{ id: string; name: string }>;
    if (services.length < 2) return { skipped: null, services: services.length, edgesWritten: 0, observationsCounted: 0 };

    const peers: PeerBucket[] = [];
    const traces: TraceFirstSeen[] = [];
    for (const s of services) {
      // Both queries walk error_events_service_time (organization_id, project_id, service_id, occurred_at DESC) over the bounded window only.
      const p = await tx.execute(sql`
        select floor(extract(epoch from occurred_at) / ${PEER_BUCKET_SECONDS})::bigint as bucket, attributes->>'peer.service' as peer,
               min(occurred_at) as first_at, max(occurred_at) as last_at, (array_agg(event_id order by occurred_at, id))[1] as event_id
        from error_events
        where organization_id = ${input.organizationId} and project_id = ${input.projectId} and service_id = ${s.id}
          and occurred_at >= ${since}::timestamptz and occurred_at <= ${until}::timestamptz and attributes->>'peer.service' is not null
        group by 1, 2 order by 1 desc, 2 limit ${MAX_GROUPS_PER_SERVICE}`);
      for (const r of p.rows as Array<{ bucket: string; peer: string; first_at: Date; last_at: Date; event_id: string }>) {
        peers.push({ sourceServiceId: s.id, peerName: r.peer, bucket: Number(r.bucket), firstAt: new Date(r.first_at), lastAt: new Date(r.last_at), eventId: r.event_id });
      }
      const t = await tx.execute(sql`
        select lower(trace_id) as trace_id, min(occurred_at) as first_at, (array_agg(event_id order by occurred_at, id))[1] as event_id
        from error_events
        where organization_id = ${input.organizationId} and project_id = ${input.projectId} and service_id = ${s.id}
          and occurred_at >= ${since}::timestamptz and occurred_at <= ${until}::timestamptz and trace_id ~ '^[0-9a-fA-F]{16,64}$'
        group by 1 order by 2 desc, 1 limit ${MAX_GROUPS_PER_SERVICE}`);
      for (const r of t.rows as Array<{ trace_id: string; first_at: Date; event_id: string }>) {
        traces.push({ serviceId: s.id, traceId: r.trace_id, firstAt: new Date(r.first_at), eventId: r.event_id });
      }
    }

    const d = serviceDependencies;
    const rows = await tx.select().from(d).where(sql`${d.projectId} = ${input.projectId}`).limit(MAX_EDGES_PER_PROJECT);
    const existing = new Map<string, ExistingEdge>(rows.map((r) => [edgeKey(r.sourceServiceId, r.targetServiceId, r.directed), {
      sourceServiceId: r.sourceServiceId, targetServiceId: r.targetServiceId, directed: r.directed, observedLastAt: r.observedLastAt,
      observedFirstAt: r.observedFirstAt, observedCount: r.observedCount, evidence: r.evidence,
    }]));

    const deltas = planObservations({ services, peers, traces, existing });
    let counted = 0;
    for (const e of deltas) {
      const prev = existing.get(edgeKey(e.sourceServiceId, e.targetServiceId, e.directed));
      const evidence = mergeEvidence(prev?.evidence ?? [], e.samples);
      // The WHERE clause is the last line of defence against double counting: a row whose watermark already reached this delta is left untouched.
      // Raw SQL on purpose: the worker holds a COLUMN-level INSERT grant, and an ORM insert would name every column (with DEFAULT).
      await tx.execute(sql`
        insert into service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, observed_count, observed_first_at, observed_last_at, observed_via, evidence, updated_at)
        values (${uuidv7()}, ${input.organizationId}, ${input.projectId}, ${e.sourceServiceId}, ${e.targetServiceId}, ${e.directed}, ${e.count}, ${e.firstAt.toISOString()}::timestamptz, ${e.lastAt.toISOString()}::timestamptz, ${e.via}, ${JSON.stringify(evidence)}::jsonb, now())
        on conflict (organization_id, project_id, source_service_id, target_service_id, directed) do update set
          observed_count = service_dependencies.observed_count + excluded.observed_count,
          observed_first_at = coalesce(service_dependencies.observed_first_at, excluded.observed_first_at),
          observed_last_at = excluded.observed_last_at, observed_via = excluded.observed_via, evidence = excluded.evidence, updated_at = now()
        where service_dependencies.observed_last_at is null or service_dependencies.observed_last_at < excluded.observed_last_at`);
      counted += e.count;
    }
    return { skipped: null, services: services.length, edgesWritten: deltas.length, observationsCounted: counted };
  });
}
