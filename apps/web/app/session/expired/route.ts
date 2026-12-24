import { NextResponse, type NextRequest } from 'next/server';
import { sessionCookieName } from '../../../lib/api-core';
import { safeNext } from '../../../lib/origin';

/** Target of every 401 from the API: drop the dead session cookie, then send the user to login. */
export function GET(req: NextRequest) {
  const next = safeNext(req.nextUrl.searchParams.get('next'), '');
  const url = new URL('/login', req.url);
  if (next) url.searchParams.set('next', next);
  const res = NextResponse.redirect(url);
  res.cookies.set(sessionCookieName(), '', { httpOnly: true, sameSite: 'lax', path: '/', secure: process.env.NODE_ENV === 'production', maxAge: 0 });
  return res;
}
