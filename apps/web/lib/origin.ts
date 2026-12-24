// CSRF layer 1: every mutating server action / route handler must come from this app's own origin.
export interface OriginInput { origin: string | null; host: string | null; forwardedHost?: string | null; forwardedProto?: string | null; configured?: string | null }

export function isSameOrigin(i: OriginInput): boolean {
  if (!i.origin) return false; // browsers send Origin on every POST; a missing Origin is rejected
  let o: URL;
  try { o = new URL(i.origin); } catch { return false; }
  if (i.configured) {
    try { return o.origin === new URL(i.configured).origin; } catch { return false; }
  }
  const host = (i.forwardedHost ?? i.host ?? '').split(',')[0]?.trim();
  if (!host || o.host !== host) return false;
  const proto = i.forwardedProto?.split(',')[0]?.trim();
  return !proto || o.protocol === `${proto}:`;
}

// Control chars, DEL/C1, any whitespace (\s covers NBSP, U+2028/2029, BOM, Unicode spaces), backslash, zero-width/bidi marks.
const BAD_CHARS = /[\x00-\x20\x7f-\x9f\s\\​-‏⁠]/;
const pathPart =(v: string): string => v.split(/[?#]/, 1)[0]!;

/**
 * Only same-origin relative paths may be used as a post-login destination (D5, no open redirect). Strict: control characters,
 * whitespace, backslashes, '//' prefixes (also after one decode), '..' segments, over-long values and anything the URL parser would
 * normalise are rejected and the fallback is returned.
 */
export function safeNext(v: unknown, fallback = '/'): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 512) return fallback;
  if (v[0] !== '/' || v[1] === '/' || BAD_CHARS.test(v)) return fallback;
  let decoded: string;
  try { decoded = decodeURIComponent(v); } catch { return fallback; }
  if (decoded[0] !== '/' || decoded.startsWith('//') || BAD_CHARS.test(decoded)) return fallback;
  if (pathPart(v).includes('..') || pathPart(decoded).includes('..')) return fallback;
  try {
    const u = new URL(v, 'http://localhost');
    if (u.origin !== 'http://localhost' || u.pathname + u.search + u.hash !== v) return fallback;
  } catch { return fallback; }
  return v;
}
