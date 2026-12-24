import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signing (SECURITY.md section 8): `X-Nexus-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>`.
 * Receivers recompute over the RAW body, compare in constant time, reject timestamps older than 5 minutes and de-duplicate on X-Nexus-Delivery-Id.
 */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** 32 random bytes, hex. Generated server-side, shown ONCE at create/rotate, stored encrypted. */
export const generateSigningSecret = (): string => `whsec_${randomBytes(32).toString('hex')}`;

export function computeSignature(secret: string, timestamp: number, body: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

export function signatureHeader(secret: string, body: Buffer | string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  return `t=${nowSeconds},v1=${computeSignature(secret, nowSeconds, body)}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'malformed' | 'stale' | 'mismatch' };

/** Reference verifier (also what the UI snippet documents). */
export function verifySignature(secret: string, header: string, body: Buffer | string, nowSeconds: number = Math.floor(Date.now() / 1000), toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS): VerifyResult {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return { ok: false, reason: 'malformed' };
  const t = Number(m[1]);
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: 'stale' };
  const expected = Buffer.from(computeSignature(secret, t, body), 'hex');
  const given = Buffer.from(m[2]!, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? { ok: true } : { ok: false, reason: 'mismatch' };
}
