import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { SecureContextOptions } from 'node:tls';

/**
 * SSRF-safe outbound webhook client (SECURITY.md section 8, plan B3.7). node:dns, node:net, node:http(s) only.
 *
 * Rules, applied at SAVE (`parseWebhookUrl` + `resolveAndValidate`) and again at EVERY send (`sendWebhook` resolves afresh):
 *  1. `https:` only. `http:` only when `allowInsecureHttp` (NEXUS_ALLOW_INSECURE_WEBHOOKS=true) AND NODE_ENV is not production.
 *  2. No userinfo, host <= 253 chars, port 443/8443 (https) or 80/8080 (http); port 0 and every other port are rejected.
 *  3. The WHATWG URL parser canonicalises decimal/octal/hex IPv4 (`2130706433`, `0x7f.1`, `017700000001`) and IPv6 forms before we look at the host.
 *     IP literals must be public; IPv4-mapped/compatible/NAT64/6to4 IPv6 are judged by their embedded IPv4 address.
 *  4. Names: localhost, *.localhost, *.internal, *.local, *.localdomain, *.home.arpa, metadata.google.internal are rejected without DNS.
 *  5. All A/AAAA records are resolved; if ANY is non-public the destination is rejected (no "pick the public one").
 *  6. The connection goes to the VALIDATED address (no second lookup between check and connect: DNS rebinding cannot swap it), with SNI and Host
 *     set to the original name and full certificate verification.
 *  7. Redirects are NEVER followed (any 3xx is a permanent `redirect_blocked`). Request body <= 256 KiB; response read is capped at 64 KiB
 *     and DISCARDED (never stored or logged); connect timeout 3 s, total timeout 10 s; one agent per request, connection closed after.
 * Error codes are generic (`ssrf_blocked`, `dns_failed`, `tls_error`, `timeout`, ...): never resolved addresses, URLs or response bodies,
 * so the sender is no internal-network oracle.
 */
export type SendErrorCode =
  | 'ssrf_blocked' | 'invalid_url' | 'dns_failed' | 'tls_error' | 'timeout' | 'connect_error' | 'redirect_blocked'
  | 'http_4xx' | 'http_5xx' | 'http_408' | 'http_425' | 'http_429' | 'payload_too_large';

export class SsrfError extends Error {
  constructor(readonly code: 'ssrf_blocked' | 'invalid_url' | 'dns_failed', message: string = code) { super(message); this.name = 'SsrfError'; }
}

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
export const defaultResolver: Resolver = async (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

export interface UrlPolicy {
  /** http:// allowed (development only; ignored when nodeEnv is production). */
  allowInsecureHttp: boolean;
  nodeEnv: string;
  /** TEST SEAM: addresses this predicate accepts are treated as public and every port is allowed. Refused (throws) when nodeEnv is production. */
  testAllowAddress?: (address: string) => boolean;
}

export const MAX_REQUEST_BYTES = 256 * 1024;
export const MAX_RESPONSE_READ_BYTES = 64 * 1024;
export const CONNECT_TIMEOUT_MS = 3000;
export const TOTAL_TIMEOUT_MS = 10_000;

const BLOCKED_NAMES = new Set(['localhost', 'metadata.google.internal', 'metadata', 'instance-data']);
const BLOCKED_SUFFIXES = ['.localhost', '.internal', '.local', '.localdomain', '.home.arpa', '.lan', '.intranet', '.corp'];
const HTTPS_PORTS = new Set([443, 8443]);
const HTTP_PORTS = new Set([80, 8080]);

// ---------------------------------------------------------------- IP classification ----------------------------------------------------

function v4ToInt(a: string): number | null {
  const p = a.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s)) return null;
    const v = Number(s);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}
const inV4 = (n: number, base: string, bits: number): boolean => {
  const b = v4ToInt(base)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((b & mask) >>> 0);
};
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
export function isPublicIPv4(address: string): boolean {
  const n = v4ToInt(address);
  if (n === null) return false;
  return !BLOCKED_V4.some(([base, bits]) => inV4(n, base, bits));
}

/** Expands an IPv6 text (no zone, no brackets) into 8 16-bit groups; null when malformed. Accepts an embedded dotted IPv4 tail. */
function v6Groups(address: string): number[] | null {
  let a = address.toLowerCase();
  if (a.includes('%')) return null; // zone ids never appear in a legitimate public destination
  const tail = a.lastIndexOf(':');
  if (a.includes('.')) {
    const n = v4ToInt(a.slice(tail + 1));
    if (n === null) return null;
    a = `${a.slice(0, tail + 1)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) { if (!/^[0-9a-f]{1,4}$/.test(g)) return null; out.push(parseInt(g, 16)); }
    return out;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}
const embeddedV4 = (g: number[], i: number): string => `${g[i]! >> 8}.${g[i]! & 255}.${g[i + 1]! >> 8}.${g[i + 1]! & 255}`;

export function isPublicIPv6(address: string): boolean {
  const g = v6Groups(address);
  if (!g) return false;
  const allZero = (from: number, to: number): boolean => g.slice(from, to).every((x) => x === 0);
  if (allZero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return isPublicIPv4(embeddedV4(g, 6)); // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible), :: and ::1 (embedded 0.0.0.x blocked)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIPv4(embeddedV4(g, 6)); // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return isPublicIPv4(embeddedV4(g, 1)); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if ((g[0]! & 0xe000) !== 0x2000) return false; // only global unicast 2000::/3 is public: excludes loopback, ULA fc00::/7, link-local fe80::/10, site-local, multicast ff00::/8, 100::/64
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return false; // documentation 3fff::/20
  return true;
}

export function isPublicAddress(address: string): boolean {
  const v = isIP(address);
  return v === 4 ? isPublicIPv4(address) : v === 6 ? isPublicIPv6(address) : false;
}

// ---------------------------------------------------------------- URL validation --------------------------------------------------------

export interface ParsedWebhookUrl { url: URL; hostname: string; port: number; literal: boolean }

function assertSeam(policy: UrlPolicy): void {
  if (policy.testAllowAddress && policy.nodeEnv === 'production') throw new Error('the SSRF test seam must never be enabled in production');
}

/** Synchronous checks (no DNS). Throws SsrfError('invalid_url' | 'ssrf_blocked'). */
export function parseWebhookUrl(raw: string, policy: UrlPolicy): ParsedWebhookUrl {
  assertSeam(policy);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || /[\u0000- \u007f]/.test(raw)) throw new SsrfError('invalid_url');
  let url: URL;
  try { url = new URL(raw); } catch { throw new SsrfError('invalid_url'); }
  const insecureOk = policy.allowInsecureHttp && policy.nodeEnv !== 'production';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && insecureOk)) throw new SsrfError('invalid_url', 'scheme');
  if (url.username !== '' || url.password !== '') throw new SsrfError('invalid_url', 'userinfo');
  if (url.hash !== '') throw new SsrfError('invalid_url', 'fragment');
  let hostname = url.hostname.toLowerCase();
  const literal6 = hostname.startsWith('[') && hostname.endsWith(']');
  if (literal6) hostname = hostname.slice(1, -1);
  if (hostname.length === 0 || hostname.length > 253) throw new SsrfError('invalid_url', 'host');
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new SsrfError('ssrf_blocked', 'port');
  const portOk = policy.testAllowAddress ? true : url.protocol === 'https:' ? HTTPS_PORTS.has(port) : HTTP_PORTS.has(port);
  if (!portOk) throw new SsrfError('ssrf_blocked', 'port');

  const literal = isIP(hostname) !== 0;
  if (literal) {
    if (!isPublicAddress(hostname) && !policy.testAllowAddress?.(hostname)) throw new SsrfError('ssrf_blocked', 'address');
    return { url, hostname, port, literal };
  }
  // A host that is entirely digits/dots/hex was meant as an IPv4 form the parser did not accept: refuse it rather than resolve it.
  if (/^[0-9a-fx.]+$/.test(hostname) && !/[g-wyz]/.test(hostname)) throw new SsrfError('invalid_url', 'host');
  const bare = hostname.replace(/\.$/, '');
  if (BLOCKED_NAMES.has(bare) || BLOCKED_SUFFIXES.some((s) => bare.endsWith(s))) throw new SsrfError('ssrf_blocked', 'name');
  if (!bare.includes('.')) throw new SsrfError('ssrf_blocked', 'name'); // single-label names resolve through search domains to internal hosts
  return { url, hostname: bare, port, literal };
}

export interface ValidatedDestination extends ParsedWebhookUrl { address: string; family: 4 | 6 }

/** Parse + resolve + classify every address. The returned `address` is the ONLY one the sender may connect to. */
export async function resolveAndValidate(raw: string, policy: UrlPolicy, resolver: Resolver = defaultResolver): Promise<ValidatedDestination> {
  const p = parseWebhookUrl(raw, policy);
  if (p.literal) return { ...p, address: p.hostname, family: isIP(p.hostname) === 6 ? 6 : 4 };
  let addrs: Array<{ address: string; family: number }>;
  try { addrs = await resolver(p.hostname); } catch { throw new SsrfError('dns_failed'); }
  if (!Array.isArray(addrs) || addrs.length === 0) throw new SsrfError('dns_failed');
  for (const a of addrs) {
    if (!isPublicAddress(a.address) && !policy.testAllowAddress?.(a.address)) throw new SsrfError('ssrf_blocked', 'address');
  }
  const first = addrs[0]!;
  return { ...p, address: first.address, family: isIP(first.address) === 6 ? 6 : 4 };
}

// ---------------------------------------------------------------- sending ---------------------------------------------------------------

export interface SendRequest {
  url: string;
  body: Buffer;
  headers: Record<string, string>;
}
export interface SendOutcome {
  ok: boolean;
  /** Present when the receiver answered. */
  status?: number;
  /** Generic failure code when !ok. */
  code?: SendErrorCode;
  /** Seconds from a Retry-After header, clamped to 15 minutes. */
  retryAfterSec?: number;
}
export interface SenderOptions extends UrlPolicy {
  resolver?: Resolver;
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxResponseBytes?: number;
  /** TEST SEAM (never in production): extra trusted CA for a local https receiver. */
  testCa?: SecureContextOptions['ca'];
}

export function classifyStatus(status: number): SendErrorCode | undefined {
  if (status >= 200 && status < 300) return undefined;
  if (status >= 300 && status < 400) return 'redirect_blocked';
  if (status === 408) return 'http_408';
  if (status === 425) return 'http_425';
  if (status === 429) return 'http_429';
  if (status >= 500) return 'http_5xx';
  return 'http_4xx';
}
/** Retryable per the plan: network error, timeout, 408, 425, 429, 5xx. Everything else (other 4xx, 3xx, SSRF failures, oversized payloads) is permanent. */
export function isRetryableCode(code: string): boolean {
  return ['timeout', 'connect_error', 'dns_failed', 'tls_error', 'http_5xx', 'http_408', 'http_425', 'http_429'].includes(code);
}

const TLS_CODES = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|ERR_OSSL|HOSTNAME_MISMATCH|ERR_CERT)/;
function mapNetworkError(e: unknown): SendErrorCode {
  const code = String((e as { code?: unknown })?.code ?? '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_failed';
  if (TLS_CODES.test(code)) return 'tls_error';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'timeout';
  return 'connect_error';
}

export async function sendWebhook(req: SendRequest, o: SenderOptions): Promise<SendOutcome> {
  assertSeam(o);
  if (req.body.length > MAX_REQUEST_BYTES) return { ok: false, code: 'payload_too_large' };
  let dest: ValidatedDestination;
  try { dest = await resolveAndValidate(req.url, o, o.resolver); } catch (e) {
    if (e instanceof SsrfError) return { ok: false, code: e.code };
    return { ok: false, code: 'ssrf_blocked' };
  }
  const connectMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const totalMs = o.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const maxRead = o.maxResponseBytes ?? MAX_RESPONSE_READ_BYTES;
  const isHttps = dest.url.protocol === 'https:';
  const hostHeader = dest.url.host; // original name (and port): receivers and virtual hosts see what the customer configured

  return new Promise<SendOutcome>((resolve) => {
    let settled = false;
    let status: number | undefined;
    let retryAfter: number | undefined;
    const done = (r: SendOutcome): void => { if (settled) return; settled = true; clearTimeout(connectTimer); clearTimeout(totalTimer); resolve(r); };
    const fromStatus = (): SendOutcome => {
      const code = classifyStatus(status!);
      return { ok: code === undefined, status: status!, ...(code ? { code } : {}), ...(retryAfter !== undefined ? { retryAfterSec: retryAfter } : {}) };
    };

    const options: https.RequestOptions = {
      // Connect to the validated address; SNI and certificate identity use the original name; a fresh agent per request (agent:false), no pooling.
      hostname: dest.address,
      port: dest.port,
      path: `${dest.url.pathname}${dest.url.search}`,
      method: 'POST',
      agent: false,
      headers: { ...req.headers, host: hostHeader, 'content-length': String(req.body.length), connection: 'close' },
      ...(isHttps && isIP(dest.hostname) === 0 ? { servername: dest.hostname } : {}),
      ...(isHttps && o.testCa ? { ca: o.testCa } : {}),
    };
    const r = (isHttps ? https : http).request(options, (res) => {
      status = res.statusCode ?? 0;
      const ra = Number(res.headers['retry-after']);
      if (Number.isFinite(ra) && ra >= 0) retryAfter = Math.min(Math.ceil(ra), 900);
      let read = 0;
      res.on('data', (c: Buffer) => { read += c.length; if (read > maxRead) { res.destroy(); done(fromStatus()); } }); // bounded read, body discarded
      res.on('end', () => done(fromStatus()));
      res.on('error', () => done(fromStatus()));
      res.on('close', () => done(fromStatus()));
    });
    const connectTimer = setTimeout(() => { r.destroy(); done({ ok: false, code: 'timeout' }); }, connectMs);
    const totalTimer = setTimeout(() => { r.destroy(); done(status !== undefined ? fromStatus() : { ok: false, code: 'timeout' }); }, totalMs);
    r.on('socket', (s) => { s.on('connect', () => clearTimeout(connectTimer)); s.on('secureConnect', () => clearTimeout(connectTimer)); });
    r.on('error', (e) => done(status !== undefined ? fromStatus() : { ok: false, code: mapNetworkError(e) }));
    r.end(req.body);
  });
}

export const defaultUrlPolicy = (env: NodeJS.ProcessEnv = process.env): UrlPolicy => ({
  nodeEnv: env.NODE_ENV ?? 'development',
  allowInsecureHttp: env.NEXUS_ALLOW_INSECURE_WEBHOOKS === 'true' && (env.NODE_ENV ?? 'development') !== 'production',
});
