import { safeNext } from './origin';
// Pure middleware decision logic (cookie presence only: the API stays the authority).
const PUBLIC = ['/login', '/register', '/verify-email', '/forgot-password', '/reset-password', '/session/expired'];

export const isPublicPath = (p: string): boolean => PUBLIC.some((x) => p === x || p.startsWith(`${x}/`));

/** Returns the redirect target for an unauthenticated request, or null to let it through. */
export function loginRedirect(pathname: string, search: string, hasSession: boolean): string | null {
  if (hasSession || isPublicPath(pathname)) return null;
  const safe = pathname === '/' && !search ? '' : safeNext(pathname + search, '');
  const next = safe ? `?next=${encodeURIComponent(safe)}` : '';
  return `/login${next}`;
}
