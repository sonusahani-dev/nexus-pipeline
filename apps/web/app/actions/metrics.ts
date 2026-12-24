'use server';
// Read-only server actions for the Metrics page. The browser never talks to the API directly: these forward the session cookie (lib/server.ts).
// Tenancy and authorization are decided by the API; nothing here is trusted for them.
import { ApiError } from '../../lib/api-core';
import { assertSameOrigin, sessionGet } from '../../lib/server';

export interface SeriesItem { id: string; service: string; name: string; kind: string; unit: string | null; attributes: Record<string, string>; first_seen_at: string; last_seen_at: string }
export interface SeriesPage { items: SeriesItem[]; next_cursor: string | null }
export interface QuerySeries { series_id: string; service: string; name: string; kind: string; unit: string | null; attributes: Record<string, string>; points: { t: string; v: number }[] }
export interface QueryResult { from: string; to: string; step_seconds: number; agg: string; series: QuerySeries[] }
export interface SeriesParams { project: string; environment: string; service?: string; name?: string; cursor?: string }
export interface QueryParams { project: string; environment: string; name: string; service?: string; attrs?: Record<string, string>; from: string; to: string; step: string; agg: string }
export type SeriesResult = { ok: true; page: SeriesPage } | { ok: false; code: string; message: string };
export type MetricQueryResult = { ok: true; result: QueryResult } | { ok: false; code: string; message: string };

const enc = encodeURIComponent;
const s = (v: unknown, max = 600): string => (typeof v === 'string' ? v.slice(0, max) : '');

function failure(e: unknown): { ok: false; code: string; message: string } {
  if (e instanceof ApiError) return { ok: false, code: e.code ?? `http_${e.status}`, message: e.message };
  throw e;
}

export async function listSeriesAction(orgId: string, p: SeriesParams): Promise<SeriesResult> {
  try {
    await assertSameOrigin();
    const qs = new URLSearchParams({ project: s(p.project, 64), environment: s(p.environment, 64), limit: '200' });
    if (p.service) qs.set('service', s(p.service, 200));
    if (p.name) qs.set('name', s(p.name, 200));
    if (p.cursor) qs.set('cursor', s(p.cursor, 1024));
    return { ok: true, page: await sessionGet<SeriesPage>(`/orgs/${enc(s(orgId, 64))}/metrics/series?${qs.toString()}`) };
  } catch (e) { return failure(e); }
}

export async function queryMetricsAction(orgId: string, p: QueryParams): Promise<MetricQueryResult> {
  try {
    await assertSameOrigin();
    const qs = new URLSearchParams({ project: s(p.project, 64), environment: s(p.environment, 64), name: s(p.name, 200), from: s(p.from, 40), to: s(p.to, 40), step: s(p.step, 8), agg: s(p.agg, 8) });
    if (p.service) qs.set('service', s(p.service, 200));
    for (const [k, v] of Object.entries(p.attrs ?? {}).slice(0, 3)) qs.set(`attr.${s(k, 64)}`, s(v, 128));
    return { ok: true, result: await sessionGet<QueryResult>(`/orgs/${enc(s(orgId, 64))}/metrics/query?${qs.toString()}`) };
  } catch (e) { return failure(e); }
}
