// Client address determination for the API's X-Nexus-Client-IP header (defect D1). Pure: no next/* imports.
import { isIP } from 'node:net';

/** NEXUS_WEB_TRUST_PROXY: number of trusted reverse-proxy hops in front of this server (integer 0..5, default 0). Invalid values throw. */
export function trustedHops(raw: string | undefined = process.env.NEXUS_WEB_TRUST_PROXY): number {
  if (raw === undefined || raw.trim() === '') return 0;
  if (!/^[0-5]$/.test(raw.trim())) throw new Error('NEXUS_WEB_TRUST_PROXY must be an integer between 0 and 5.');
  return Number(raw.trim());
}

/**
 * Picks the client address from X-Forwarded-For counting from the RIGHT: with N trusted hops the N-th entry from the right is the
 * address the outermost trusted proxy saw connecting to it. Entries to its left are client-controlled and ignored.
 * N = 0 trusts no header at all (x-forwarded-for and x-real-ip are ignored). Returns undefined when it cannot be determined safely.
 */
export function clientIpFrom(xForwardedFor: string | null | undefined, hops: number): string | undefined {
  if (!Number.isInteger(hops) || hops <= 0 || !xForwardedFor) return undefined;
  const parts = xForwardedFor.split(',').map((s) => s.trim());
  if (hops > parts.length) return undefined;
  const candidate = parts[parts.length - hops]!;
  return isIP(candidate) !== 0 ? candidate.toLowerCase() : undefined;
}

export const clientIpFromHeaders = (get: (name: string) => string | null, hops: number = trustedHops()): string | undefined =>
  clientIpFrom(get('x-forwarded-for'), hops);
