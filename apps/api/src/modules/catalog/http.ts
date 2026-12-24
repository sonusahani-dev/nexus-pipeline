import type { Request } from 'express';
import type { ZodType } from 'zod';
import { ProblemException } from '../platform/index.js';

const MAX_JSON_BYTES = 16 * 1024;

/**
 * Reads a small JSON request body (the app runs with bodyParser off because ingestion reads its own raw body). Hard size cap,
 * JSON content-type required when a body is present. If another layer already parsed it (req.body object), that is used.
 */
export async function readJsonBody(req: Request): Promise<unknown> {
  const pre = (req as Request & { body?: unknown }).body;
  if (pre !== undefined && pre !== null && typeof pre === 'object' && Object.keys(pre).length > 0) return pre;
  const len = Number(req.headers['content-length'] ?? 0);
  if (len > MAX_JSON_BYTES) throw new ProblemException(413, 'payload_too_large', 'request body too large', { connection: 'close' });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > MAX_JSON_BYTES) throw new ProblemException(413, 'payload_too_large', 'request body too large', { connection: 'close' });
    chunks.push(b);
  }
  if (size === 0) return undefined;
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new ProblemException(415, 'unsupported_media_type', 'content-type must be application/json');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProblemException(400, 'invalid_json', 'request body is not valid JSON'); }
}

/** Parses and validates a body with a (strict) Zod schema. Unknown fields are rejected by the schemas themselves. */
export async function parseBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
  const raw = await readJsonBody(req);
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new ProblemException(400, 'validation_failed', 'request body is invalid', {}, { errors: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return r.data;
}

/** Postgres unique violation, whether raised directly by pg or wrapped by Drizzle (`cause`). */
export function isUniqueViolation(e: unknown): boolean {
  const code = (x: unknown) => (x && typeof x === 'object' ? (x as { code?: unknown }).code : undefined);
  return code(e) === '23505' || code((e as { cause?: unknown } | null)?.cause) === '23505';
}

export interface Page<T> { items: T[]; nextCursor: string | null }
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;
export const clampLimit = (v: string | undefined): number => {
  if (v === undefined) return DEFAULT_PAGE;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ProblemException(400, 'invalid_limit', 'limit must be a positive integer');
  return Math.min(n, MAX_PAGE);
};
export const decodeIdCursor = (c: string | undefined): string | null => {
  if (!c) return null;
  const id = Buffer.from(c, 'base64url').toString('utf8');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ProblemException(400, 'invalid_cursor', 'cursor is not valid');
  return id;
};
export const encodeIdCursor = (id: string): string => Buffer.from(id).toString('base64url');
