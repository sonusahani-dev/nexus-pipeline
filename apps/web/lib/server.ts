// Next-bound server helpers: forward the browser's session cookie to the API, enforce the Origin rule, relay Set-Cookie.
// Only imported from server components, server actions and route handlers.
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { ApiError, apiBase, call, callJson, describeError, mutate, sessionCookieName, type ApiDeps } from './api-core';
import { clientIpFromHeaders } from './client-ip';
import { relayCookies } from './cookies';
import type { FormState } from './form-state';
import { isSameOrigin, safeNext } from './origin';

const production = () => process.env.NODE_ENV === 'production';
/** Single construction point for every API call: adds the vouched client address derived from the incoming request headers. */
export async function deps(): Promise<ApiDeps> {
  const h = await headers();
  return { fetch: (i, init) => fetch(i, init), base: apiBase(), clientIp: clientIpFromHeaders((n) => h.get(n)) };
}

export async function sessionCookie(): Promise<string | undefined> {
  const c = (await cookies()).get(sessionCookieName());
  return c ? `${c.name}=${c.value}` : undefined;
}

/** Rejects a mutation whose Origin is not this app's own origin. */
export async function assertSameOrigin(): Promise<void> {
  const h = await headers();
  const ok = isSameOrigin({
    origin: h.get('origin'), host: h.get('host'), forwardedHost: h.get('x-forwarded-host'),
    forwardedProto: h.get('x-forwarded-proto'), configured: process.env.NEXUS_WEB_ORIGIN,
  });
  if (!ok) throw new ApiError(403, 'Cross-origin request rejected.', 'origin_mismatch');
}

export async function expiredRedirect(): Promise<never> {
  const next = safeNext((await headers()).get('x-nexus-path'), '');
  redirect(`/session/expired${next ? `?next=${encodeURIComponent(next)}` : ''}`);
}

/** A 401 from the API means the session is gone: clear the cookie (route handler) and go to login. */
async function on401(e: unknown): Promise<never> {
  if (e instanceof ApiError && e.unauthenticated) return expiredRedirect();
  throw e;
}

/** Authenticated read (server components). */
export async function sessionGet<T>(path: string): Promise<T> {
  const cookie = await sessionCookie();
  if (!cookie) return expiredRedirect();
  try {
    return (await callJson<T>(await deps(), { path, cookie })).data;
  } catch (e) {
    return on401(e);
  }
}

/** Authenticated mutation (server actions): Origin check, cookie + X-Nexus-CSRF forwarded. */
export async function sessionMutate<T = unknown>(path: string, method: string, body?: unknown): Promise<{ data: T; res: Response }> {
  await assertSameOrigin();
  const cookie = await sessionCookie();
  if (!cookie) return expiredRedirect();
  try {
    return await mutate<T>(await deps(), { method, path, body, cookie });
  } catch (e) {
    return on401(e);
  }
}

/** Unauthenticated mutation (login, register, ...): Origin check, no session. */
export async function publicPost<T = unknown>(path: string, body: unknown): Promise<{ data: T; res: Response }> {
  await assertSameOrigin();
  return callJson<T>(await deps(), { method: 'POST', path, body });
}

/** Re-issues the API's session cookie on the browser (login, change-password) or removes it (logout). */
export async function relaySessionCookie(res: Response): Promise<void> {
  const store = await cookies();
  for (const c of relayCookies(res.headers.getSetCookie(), sessionCookieName(), production())) {
    if (c.remove) store.delete({ name: c.name, path: '/' });
    else store.set(c.name, c.value, c.options);
  }
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).delete({ name: sessionCookieName(), path: '/' });
}

/** Runs a form action body; ApiErrors become form messages, redirects/other errors propagate. */
export async function run(fn: () => Promise<FormState | void>): Promise<FormState> {
  try {
    return (await fn()) ?? {};
  } catch (e) {
    if (e instanceof ApiError) return { error: describeError(e) };
    throw e;
  }
}

export { call };
