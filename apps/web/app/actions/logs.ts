'use server';
// Read-only server actions for the log explorer. The browser never talks to the API directly: these forward the session cookie (lib/server.ts).
// Tenancy and authorization are decided by the API; nothing here is trusted for them.
import { ApiError } from '../../lib/api-core';
import { assertSameOrigin, sessionGet } from '../../lib/server';

export interface LogItem {
  id: string; occurred_at: string; received_at: string; severity: string; service: string; message: string; message_truncated: boolean;
  body: unknown; body_truncated: boolean; logger: string | null; trace_id: string | null; span_id: string | null; release: string | null;
  attributes: Record<string, unknown>; flags: string[];
}
export interface LogPage { items: LogItem[]; next_cursor: string | null; truncated: boolean; effective_window: { from: string; to: string } }
export interface LogsParams { project: string; environment: string; from: string; to: string; q?: string; cursor?: string }
export type LogsResult = { ok: true; page: LogPage } | { ok: false; code: string; message: string };
export type LogDetailResult = { ok: true; item: LogItem } | { ok: false; code: string; message: string };

const enc = encodeURIComponent;
const s = (v: unknown, max = 600): string => (typeof v === 'string' ? v.slice(0, max) : '');

export async function searchLogsAction(orgId: string, p: LogsParams): Promise<LogsResult> {
  try {
    await assertSameOrigin();
    const qs = new URLSearchParams({ project: s(p.project, 64), environment: s(p.environment, 64), from: s(p.from, 40), to: s(p.to, 40), limit: '100' });
    if (p.q) qs.set('q', s(p.q, 600));
    if (p.cursor) qs.set('cursor', s(p.cursor, 600));
    return { ok: true, page: await sessionGet<LogPage>(`/orgs/${enc(s(orgId, 64))}/logs?${qs.toString()}`) };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, code: e.code ?? `http_${e.status}`, message: e.message };
    throw e;
  }
}

export async function logDetailAction(orgId: string, id: string, occurredAt: string): Promise<LogDetailResult> {
  try {
    await assertSameOrigin();
    return { ok: true, item: await sessionGet<LogItem>(`/orgs/${enc(s(orgId, 64))}/logs/${enc(s(id, 64))}?occurred_at=${enc(s(occurredAt, 40))}`) };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, code: e.code ?? `http_${e.status}`, message: e.message };
    throw e;
  }
}
