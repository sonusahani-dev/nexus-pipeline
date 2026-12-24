import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// scrypt via node:crypto (ADR-008): OWASP-accepted parameters (N=2^17, r=8, p=1), no native dependency, async (off the event loop).
const N = 131072;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 256 * 1024 * 1024;

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => scryptCb(password.normalize('NFKC'), salt, keylen, opts, (e, k) => (e ? reject(e) : resolve(k))));

/** Returns a self-describing string `scrypt$N$r$p$<salt b64>$<hash b64>` so parameters can be raised later (see needsRehash). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function parse(stored: string): { n: number; r: number; p: number; salt: Buffer; key: Buffer } | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![n, r, p].every((x) => Number.isInteger(x) && x > 0)) return null;
  return { n, r, p, salt: Buffer.from(parts[4]!, 'base64'), key: Buffer.from(parts[5]!, 'base64') };
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const h = parse(stored);
  if (!h || h.n > 2 ** 20) return false;
  const key = await scrypt(password, h.salt, h.key.length, { N: h.n, r: h.r, p: h.p, maxmem: MAXMEM });
  return key.length === h.key.length && timingSafeEqual(key, h.key);
}

/** True when the stored hash uses weaker parameters than the current ones (re-hash transparently after a successful login). */
export const needsRehash = (stored: string): boolean => { const h = parse(stored); return !h || h.n < N || h.r < R || h.p < P; };

/** Same amount of work for unknown accounts, so login timing does not reveal which emails exist. */
let dummy: Promise<string> | undefined;
export const dummyVerify = async (password: string): Promise<void> => { dummy ??= hashPassword('dummy-password-for-timing'); await verifyPassword(password, await dummy); };

export function passwordPolicyViolation(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  return null;
}
