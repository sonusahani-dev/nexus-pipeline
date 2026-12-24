import { NextResponse, type NextRequest } from 'next/server';
import { loginRedirect } from './lib/auth-routes';

const COOKIE = process.env.NODE_ENV === 'production' ? '__Host-nexus_session' : 'nexus_session';

export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  const target = loginRedirect(pathname, search, req.cookies.has(COOKIE));
  if (target) return NextResponse.redirect(new URL(target, req.url));
  const headers = new Headers(req.headers);
  headers.set('x-nexus-path', pathname + search); // lets server components build ?next= when the API reports 401
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
