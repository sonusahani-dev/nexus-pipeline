import { createHmac, timingSafeEqual } from 'node:crypto';
import { isUuid } from '@nexus/database';
import { ProblemException } from '../platform/index.js';

export const CHAIN_CAP = 1000;
const DOMAIN = 'nexus:logs:cursor:v1\u0000';
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const MAX_CURSOR_CHARS = 512;

export interface Cursor { t: string; id: string; n: number }
const bad = () => new ProblemException(400, 'invalid_cursor', 'cursor is not valid for this query');

/**
 * Truncated HMAC (128 bits) under a domain-separated server secret over the normalized filter set AND the cursor position (t, id, n), so a
 * cursor can neither be replayed with different filters nor edited (for example to reset the running count past the chain cap).
 */
export const filterHash = (secret: string, filter: unknown, c?: Cursor): string => createHmac('sha256', secret).update(DOMAIN).update(JSON.stringify([filter, c ? [c.t, c.id, c.n] : null])).digest().subarray(0, 16).toString('base64url');

export const encodeCursor = (secret: string, c: Cursor, filter: unknown): string => Buffer.from(JSON.stringify({ t: c.t, id: c.id, n: c.n, h: filterHash(secret, filter, c) })).toString('base64url');

/** Decodes and verifies; any malformation, tampering or replay with a different filter set is 400 invalid_cursor. */
export function decodeCursor(secret: string, raw: string, filter: unknown): Cursor {
  if (raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let v: { t?: unknown; id?: unknown; n?: unknown; h?: unknown };
  try { v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as typeof v; } catch { throw bad(); }
  if (!v || typeof v !== 'object' || typeof v.t !== 'string' || !MICRO_ISO.test(v.t) || typeof v.id !== 'string' || !isUuid(v.id)
    || typeof v.n !== 'number' || !Number.isInteger(v.n) || v.n < 0 || v.n >= CHAIN_CAP || typeof v.h !== 'string') throw bad();
  const want = Buffer.from(filterHash(secret, filter, { t: v.t, id: v.id, n: v.n }));
  const got = Buffer.from(v.h);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw bad();
  return { t: v.t, id: v.id, n: v.n };
}
