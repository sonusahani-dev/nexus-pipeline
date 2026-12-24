import Link from 'next/link';
import { cookies } from 'next/headers';
import { sessionCookieName } from '../lib/api-core';
import { logoutAction } from '../app/actions/auth';
import { call, deps, sessionCookie } from '../lib/server';

/** Top bar. Signed-out (no cookie) shows only the brand; the user name comes from GET /auth/me and is best effort. */
export async function Header() {
  const has = (await cookies()).has(sessionCookieName());
  let name: string | null = null;
  if (has) {
    try {
      const res = await call(await deps(), { path: '/auth/me', cookie: await sessionCookie() });
      name = ((await res.json()) as { user?: { name?: string; email?: string } }).user?.name ?? null;
    } catch { /* API down or session expired: the page itself handles it */ }
  }
  return (
    <header className="top">
      <Link href="/" className="brand">NEXUS</Link>
      <span className="spacer" />
      {has && (
        <>
          {name && <span className="muted">{name}</span>}
          <Link href="/account">Account</Link>
          <form action={logoutAction}><button type="submit" className="link">Log out</button></form>
        </>
      )}
    </header>
  );
}
