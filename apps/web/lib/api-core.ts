// Framework-free API client core (no next/* imports) so cookie/CSRF forwarding and error mapping are unit-testable with a mock fetch.
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly retryAfter?: number) { super(message); }
  get unauthenticated(): boolean { return this.status === 401; }
  get forbidden(): boolean { return this.status === 403; }
  get notFound(): boolean { return this.status === 404; }
}

/** clientIp: end-user address determined by the web server (client-ip.ts); undefined = unattributed. proxySecret overrides the env (tests). */
export interface ApiDeps { fetch: typeof fetch; base: string; clientIp?: string; proxySecret?: string }
export interface CallOpts { method?: string; path: string; body?: unknown; cookie?: string; csrf?: string }

export const CSRF_HEADER = 'X-Nexus-CSRF';
export const PROXY_AUTH_HEADER = 'X-Nexus-Proxy-Auth';
export const CLIENT_IP_HEADER = 'X-Nexus-Client-IP';
const DEV_PROXY_SECRET = 'dev-only-proxy-secret-do-not-use-in-production-0123456789';

/** Shared secret proving to the API that this server vouches for X-Nexus-Client-IP. Production refuses a missing/short secret and never uses the dev default. */
export function proxySecret(env: Record<string, string | undefined> = process.env): string {
  const v = env.NEXUS_PROXY_SECRET;
  if (env.NODE_ENV === 'production') {
    if (!v || v.length < 32) throw new Error('NEXUS_PROXY_SECRET must be set to at least 32 characters in production.');
    return v;
  }
  return v && v.length > 0 ? v : DEV_PROXY_SECRET;
}
export const apiBase = (): string => process.env.NEXUS_API_URL ?? 'http://127.0.0.1:3001';
export const sessionCookieName = (production: boolean = process.env.NODE_ENV === 'production'): string =>
  production ? '__Host-nexus_session' : 'nexus_session';

/** Issues one API request. Forwards the session cookie and (for mutations) the CSRF header. Maps every non-2xx to ApiError. */
export async function call(deps: ApiDeps, o: CallOpts): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json, application/problem+json' };
  headers[PROXY_AUTH_HEADER] = deps.proxySecret ?? proxySecret(); // throws in production when misconfigured, before any request
  if (deps.clientIp) headers[CLIENT_IP_HEADER] = deps.clientIp;
  if (o.cookie) headers.cookie = o.cookie;
  if (o.csrf) headers[CSRF_HEADER] = o.csrf;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await deps.fetch(`${deps.base}/api/v1${o.path}`, {
      method: o.method ?? 'GET', headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), cache: 'no-store', redirect: 'manual',
    });
  } catch {
    throw new ApiError(503, 'The API is unreachable.', 'unreachable');
  }
  if (res.ok) return res;
  let detail = res.statusText || `HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const b = (await res.json()) as { detail?: string; code?: string };
    detail = b.detail ?? detail;
    code = b.code;
  } catch { /* non-JSON body */ }
  const ra = Number(res.headers.get('retry-after'));
  throw new ApiError(res.status, detail, code, Number.isFinite(ra) && ra > 0 ? ra : undefined);
}

export async function callJson<T>(deps: ApiDeps, o: CallOpts): Promise<{ data: T; res: Response }> {
  const res = await call(deps, o);
  const text = await res.text();
  return { data: (text ? JSON.parse(text) : undefined) as T, res };
}

/** The CSRF token is derived from the session: fetched server-side per request, never stored in or sent to the browser. */
export async function fetchCsrf(deps: ApiDeps, cookie: string): Promise<string> {
  const { data } = await callJson<{ csrfToken: string }>(deps, { path: '/auth/me', cookie });
  return data.csrfToken;
}

/** Session-authenticated state-changing call: cookie + freshly fetched X-Nexus-CSRF. */
export async function mutate<T>(deps: ApiDeps, o: CallOpts & { cookie: string }): Promise<{ data: T; res: Response }> {
  const csrf = await fetchCsrf(deps, o.cookie);
  return callJson<T>(deps, { ...o, method: o.method ?? 'POST', csrf });
}

/** Human message for an ApiError (shown in forms). */
export function describeError(e: ApiError): string {
  if (e.status === 429) return `Too many attempts.${e.retryAfter ? ` Try again in ${e.retryAfter} seconds.` : ' Try again later.'}`;
  if (e.status === 403 && e.code === 'email_not_verified') return 'Your email address is not verified yet. Check your inbox for the verification link.';
  if (e.status === 401) return 'Invalid credentials or expired session.';
  return e.message;
}

/** Normalises list responses that may be a bare array or { items }. */
export const itemsOf = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : ((v as { items?: T[] } | undefined)?.items ?? []));
