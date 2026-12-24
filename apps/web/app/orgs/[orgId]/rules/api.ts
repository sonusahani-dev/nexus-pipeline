// Server-side API access of the rules pages. Reads use sessionGet (cookie forwarded, 401 redirects to login); mutations go through ruleRequest,
// which mirrors sessionMutate (same-origin check, per-request CSRF token fetched server-side, cookie forwarded) but keeps the structured
// problem+json body (`errors[]`) so invalid_params can be rendered per field. No token is ever sent to the browser.
import { ApiError, CLIENT_IP_HEADER, CSRF_HEADER, PROXY_AUTH_HEADER, fetchCsrf, proxySecret } from '../../../../lib/api-core';
import { assertSameOrigin, deps, expiredRedirect, sessionCookie, sessionGet } from '../../../../lib/server';
import type { FieldError, RuleDto } from './form-logic';

const enc = encodeURIComponent;

export interface ProjectOption { id: string; name: string; archivedAt?: string | null; environments: Array<{ id: string; name: string }> }
export interface RuleListPage { items: RuleDto[]; next_cursor: string | null }
export interface RuleState { environment_id: string; state: string; last_evaluated_at: string | null; last_value: number | null; cooldown_until: string | null }
export interface RuleDetail extends RuleDto { states: RuleState[] }
export interface Firing {
  id: string; kind: string; environment_id: string; fired_at: string; observed_value: number | null; window_start: string | null; window_end: string | null;
  subject_type: string | null; subject_id: string | null; incident_id: string | null;
}
export interface FiringPage { items: Firing[]; next_cursor: string | null }

export const listRules = (orgId: string, cursor?: string, projectId?: string): Promise<RuleListPage> =>
  sessionGet(`/orgs/${enc(orgId)}/rules?limit=25${cursor ? `&cursor=${enc(cursor)}` : ''}${projectId ? `&project_id=${enc(projectId)}` : ''}`);
export const getRule = (orgId: string, ruleId: string): Promise<RuleDetail> => sessionGet(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}`);
export const listFirings = (orgId: string, ruleId: string): Promise<FiringPage> => sessionGet(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}/firings?limit=25`);
export async function listProjects(orgId: string): Promise<ProjectOption[]> {
  const v = await sessionGet<{ items?: ProjectOption[] } | ProjectOption[]>(`/orgs/${enc(orgId)}/projects?limit=200`);
  return (Array.isArray(v) ? v : v.items ?? []).filter((p) => !p.archivedAt);
}

export type RuleCallResult<T = unknown> = { ok: true; data: T } | { ok: false; status: number; code?: string; message: string; errors?: FieldError[] };

export async function ruleRequest<T = unknown>(path: string, method: string, body?: unknown): Promise<RuleCallResult<T>> {
  await assertSameOrigin();
  const cookie = await sessionCookie();
  if (!cookie) return expiredRedirect();
  const d = await deps();
  let csrf: string;
  try {
    csrf = await fetchCsrf(d, cookie);
  } catch (e) {
    if (e instanceof ApiError && e.unauthenticated) return expiredRedirect();
    throw e;
  }
  const headers: Record<string, string> = { accept: 'application/json, application/problem+json', cookie, [CSRF_HEADER]: csrf, [PROXY_AUTH_HEADER]: proxySecret() };
  if (d.clientIp) headers[CLIENT_IP_HEADER] = d.clientIp;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await d.fetch(`${d.base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', redirect: 'manual' });
  } catch {
    return { ok: false, status: 503, code: 'unreachable', message: 'The API is unreachable.' };
  }
  if (res.status === 401) return expiredRedirect();
  const text = await res.text();
  let json: unknown;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  if (res.ok) return { ok: true, data: json as T };
  const p = (json ?? {}) as { detail?: string; code?: string; errors?: FieldError[] };
  return { ok: false, status: res.status, ...(p.code ? { code: p.code } : {}), message: p.detail ?? res.statusText ?? `HTTP ${res.status}`, ...(Array.isArray(p.errors) ? { errors: p.errors } : {}) };
}
