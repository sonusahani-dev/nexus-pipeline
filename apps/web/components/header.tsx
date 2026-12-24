import Link from 'next/link';
import { cookies } from 'next/headers';
import { sessionCookieName } from '../lib/api-core';
import { logoutAction } from '../app/actions/auth';
import { call, deps, sessionCookie } from '../lib/server';
import { Button } from './ui';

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
      <Link href="/" className="brand">
        <svg className="brand-mark" width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="6" fill="url(#nx-brand-grad)" />
          <path d="M7.5 16V8L16.5 16V8" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <defs>
            <linearGradient id="nx-brand-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop stopColor="#023e8a" />
              <stop offset="1" stopColor="#00b4d8" />
            </linearGradient>
          </defs>
        </svg>
        <span>NEXUS</span>
      </Link>
      <span className="spacer" />
      {has && (
        <div className="top-actions">
          {name && <span className="nx-user-pill">{name}</span>}
          <Link href="/account" className="top-link">Account</Link>
          <form action={logoutAction}><Button type="submit" variant="ghost" size="sm">Log out</Button></form>
        </div>
      )}
    </header>
  );
}
