import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 256-bit opaque token (session cookie, email-verification, password-reset and invitation tokens). Only its hash is stored. */
export const newOpaqueToken = (): string => randomBytes(32).toString('base64url');

/** SHA-256 of a high-entropy random token (no salt/slow hash needed: the input is 256 bits of CSPRNG output, not a password). */
export const hashToken = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();

/** Per-session CSRF value: HMAC(server secret, raw session token). Stateless, rotates with the session, never stored. */
export const csrfFor = (secret: string, sessionToken: string): string => createHmac('sha256', secret).update('csrf:').update(sessionToken).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Minimal Cookie header parser (no dependency). Returns the first occurrence of `name`. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      try { return decodeURIComponent(v); } catch { return undefined; }
    }
  }
  return undefined;
}
