import { isIP } from 'node:net';
import type { Request } from 'express';
import { safeEqual } from './security.js';

/** Header the dashboard server (the only trusted caller that is not a browser or SDK) uses to vouch for a client address. */
export const PROXY_AUTH_HEADER = 'x-nexus-proxy-auth';
export const CLIENT_IP_HEADER = 'x-nexus-client-ip';

export interface ClientIpResult {
  /** Best attributable client address, or undefined when it cannot be attributed to a real client. */
  ip: string | undefined;
  /** Where it came from: 'proxy-header' (vouched by the dashboard server), 'socket' (direct or trusted-proxy hops) or 'unattributed'. */
  source: 'proxy-header' | 'socket' | 'unattributed';
}

/**
 * Client address resolution (ADR-008, SECURITY.md 3 and 4.3). Throttling and audit must never key on the web server's own
 * address, otherwise one attacker blocks every dashboard login (defect D1).
 *
 *  1. The dashboard server calls the API server-to-server. It sends X-Nexus-Proxy-Auth: <NEXUS_PROXY_SECRET> (constant-time
 *     compared) and X-Nexus-Client-IP: <address it determined>. Only then is the header believed (and it must be a valid IP).
 *  2. If the proxy secret is valid but the header is missing/invalid the address is UNATTRIBUTED: callers must not use an IP
 *     throttle key (account-level throttling still applies) and audit records no address.
 *  3. Otherwise (SDKs, direct callers) the Express \`req.ip\` is used; it honors X-Forwarded-For only for the number of trusted
 *     proxy hops configured in NEXUS_TRUST_PROXY (default 0: the socket address).
 */
export function resolveClientIp(req: Pick<Request, 'headers' | 'ip'>, proxySecret: string): ClientIpResult {
  const presented = req.headers[PROXY_AUTH_HEADER];
  if (typeof presented === 'string' && presented.length > 0) {
    if (proxySecret.length > 0 && safeEqual(presented, proxySecret)) {
      const claimed = req.headers[CLIENT_IP_HEADER];
      if (typeof claimed === 'string' && isIP(claimed.trim()) !== 0) return { ip: claimed.trim().toLowerCase(), source: 'proxy-header' };
      return { ip: undefined, source: 'unattributed' };
    }
    // A wrong secret is treated like no proxy at all (never believe the client-IP header).
  }
  return req.ip ? { ip: req.ip, source: 'socket' } : { ip: undefined, source: 'unattributed' };
}
