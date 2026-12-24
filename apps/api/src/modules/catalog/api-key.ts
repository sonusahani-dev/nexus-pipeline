import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { KEY_FORMAT } from '@nexus/shared';

export type EnvironmentName = 'development' | 'staging' | 'production';

/** Key format nxs_<env>_<prefix>_<secret> (ADR-004 3.4): only the prefix and a hash of the secret are ever stored. */
export interface ParsedKey { environment: EnvironmentName; prefix: string; secret: string }

export function parseApiKey(raw: string): ParsedKey | null {
  const m = KEY_FORMAT.exec(raw);
  return m ? { environment: m[1] as EnvironmentName, prefix: m[2]!, secret: m[3]! } : null;
}

/** SHA-256 is appropriate: the secret is >= 192 bits of CSPRNG output, so a slow password hash would add cost without benefit. */
export const hashSecret = (secret: string): Buffer => createHash('sha256').update(secret).digest();

export function secretMatches(secret: string, storedHash: Buffer): boolean {
  const h = hashSecret(secret);
  return storedHash.length === h.length && timingSafeEqual(h, storedHash);
}

const PREFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function generateApiKey(environment: EnvironmentName): { key: string; prefix: string; secretHash: Buffer } {
  const bytes = randomBytes(12);
  const prefix = Array.from(bytes, (b) => PREFIX_ALPHABET[b % PREFIX_ALPHABET.length]).join('');
  const secret = randomBytes(32).toString('base64url');
  return { key: `nxs_${environment}_${prefix}_${secret}`, prefix, secretHash: hashSecret(secret) };
}
