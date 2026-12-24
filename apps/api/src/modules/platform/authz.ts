import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata, UseGuards, applyDecorators } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { isUuid } from '@nexus/database';
import { can, type Permission, type Role } from '@nexus/shared';
import { CONFIG } from './tokens.js';
import type { AppConfig } from './config.js';
import { ProblemException } from './problem.js';
import { readCookie, safeEqual } from './security.js';

/**
 * Authentication and authorization guards (SECURITY.md 3-4). They live in `platform` because every product module (tenancy,
 * catalog, errors, later incidents) must use them while the module matrix forbids most of those modules importing identity/tenancy.
 * The guards depend on two PORTS implemented elsewhere: SessionResolver (identity) and MembershipResolver (tenancy).
 */

export interface ResolvedSession {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  emailVerified: boolean;
  /** Per-session CSRF value (csrfFor(secret, rawToken)). The client must echo it in X-Nexus-CSRF on state-changing requests. */
  csrfToken: string;
}
export interface SessionResolver {
  /** Cookie name in use (differs between production `__Host-` and development). */
  readonly cookieName: string;
  /** Validates the raw cookie token: not revoked, not past idle/absolute expiry, user not disabled. Slides the idle window. null = no valid session. */
  resolve(rawToken: string, meta: { ip?: string; userAgent?: string }): Promise<ResolvedSession | null>;
}
export const SESSION_RESOLVER = Symbol('SESSION_RESOLVER');

export interface Membership { organizationId: string; userId: string; role: Role }
export interface MembershipResolver {
  /** Membership of `userId` in `organizationId`, read through RLS in user context. null = not a member (or org deleted). */
  find(userId: string, organizationId: string): Promise<Membership | null>;
}
export const MEMBERSHIP_RESOLVER = Symbol('MEMBERSHIP_RESOLVER');

export type AuthedRequest = Request & { requestId?: string; clientIp?: string | undefined; clientIpSource?: 'proxy-header' | 'socket' | 'unattributed'; auth?: ResolvedSession; org?: Membership };

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Requires a valid session cookie; on state-changing methods also requires the CSRF header and an allowed Origin. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(SESSION_RESOLVER) private readonly sessions: SessionResolver, @Inject(CONFIG) private readonly config: AppConfig) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = readCookie(req.headers.cookie, this.sessions.cookieName);
    if (!token) throw unauthorized();
    const session = await this.sessions.resolve(token, { ...(req.clientIp ?? req.ip ? { ip: (req.clientIp ?? req.ip)! } : {}), ...(req.headers['user-agent'] ? { userAgent: String(req.headers['user-agent']).slice(0, 400) } : {}) });
    if (!session) throw unauthorized();
    if (!session.emailVerified) throw new ProblemException(403, 'email_not_verified', 'verify your email address first');
    if (UNSAFE.has(req.method)) {
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== this.config.webOrigin) throw new ProblemException(403, 'csrf_failed', 'request origin is not allowed');
      const header = req.headers['x-nexus-csrf'];
      if (typeof header !== 'string' || !safeEqual(header, session.csrfToken)) throw new ProblemException(403, 'csrf_failed', 'missing or invalid CSRF token');
    }
    req.auth = session;
    return true;
  }
}

/**
 * Org-scoped authorization. The organization comes from the URL but is NEVER trusted: it is validated against the authenticated
 * user's membership. Not a member (or unknown/invalid id) is 404, so foreign organizations are indistinguishable from missing
 * ones; a member lacking the permission is 403. Must run after AuthGuard (OrgScoped composes both).
 */
export const PERMISSION_KEY = 'nexus:permission';

@Injectable()
export class OrgGuard implements CanActivate {
  constructor(@Inject(MEMBERSHIP_RESOLVER) private readonly memberships: MembershipResolver, @Inject(Reflector) private readonly reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.auth) throw unauthorized();
    const orgId = (req.params as Record<string, string> | undefined)?.orgId;
    if (!orgId || !isUuid(orgId)) throw notFound();
    const m = await this.memberships.find(req.auth.userId, orgId);
    if (!m) throw notFound();
    const needed = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (needed && !can(m.role, needed)) throw new ProblemException(403, 'forbidden', `your role does not allow this action (${needed})`);
    req.org = m;
    return true;
  }
}

/** Route/controller needs a session only (user-level resources: profile, my organizations, invitation acceptance). */
export const Authenticated = () => UseGuards(AuthGuard);

/** Route/controller is scoped to `/orgs/:orgId/...`: session + verified membership + the named permission. */
export const OrgScoped = (permission: Permission) => applyDecorators(SetMetadata(PERMISSION_KEY, permission), UseGuards(AuthGuard, OrgGuard));

export const unauthorized = () => new ProblemException(401, 'unauthorized', 'authentication required', { 'www-authenticate': 'Session' });
export const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
