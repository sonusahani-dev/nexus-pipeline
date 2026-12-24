// Set-Cookie parsing and the rules for re-issuing the API's session cookie to the browser.
export interface ParsedSetCookie { name: string; value: string; maxAge?: number; expires?: number }
export interface RelayedCookie {
  name: string; value: string; remove: boolean;
  options: { httpOnly: true; sameSite: 'lax'; path: '/'; secure: boolean; maxAge?: number; expires?: Date };
}

export function parseSetCookie(header: string): ParsedSetCookie | null {
  const parts = header.split(';').map((p) => p.trim());
  const first = parts.shift() ?? '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const out: ParsedSetCookie = { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim() };
  for (const p of parts) {
    const i = p.indexOf('=');
    const k = (i < 0 ? p : p.slice(0, i)).toLowerCase();
    const v = i < 0 ? '' : p.slice(i + 1);
    if (k === 'max-age' && /^-?\d+$/.test(v)) out.maxAge = Number(v);
    if (k === 'expires' && !Number.isNaN(Date.parse(v))) out.expires = Date.parse(v);
  }
  return out;
}

/**
 * Turns the API's Set-Cookie headers into the cookies to set on the browser. Only the session cookie (exact configured name) is
 * relayed; attributes are forced (HttpOnly, SameSite=Lax, Path=/, Secure in production, host-only: never a Domain).
 */
export function relayCookies(setCookies: string[], sessionName: string, production: boolean, now: number = Date.now()): RelayedCookie[] {
  const out: RelayedCookie[] = [];
  for (const h of setCookies) {
    const c = parseSetCookie(h);
    if (!c || c.name !== sessionName) continue;
    const expired = c.value === '' || (c.maxAge !== undefined && c.maxAge <= 0) || (c.expires !== undefined && c.expires <= now);
    const options: RelayedCookie['options'] = { httpOnly: true, sameSite: 'lax', path: '/', secure: production };
    if (c.maxAge !== undefined && c.maxAge > 0) options.maxAge = c.maxAge;
    else if (c.expires !== undefined) options.expires = new Date(c.expires);
    out.push({ name: c.name, value: c.value, remove: expired, options });
  }
  return out;
}
