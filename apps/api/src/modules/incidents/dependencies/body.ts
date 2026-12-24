import type { Request } from 'express';
import type { ZodType } from 'zod';
import { ProblemException } from '../../platform/index.js';

const MAX_JSON_BYTES = 8 * 1024;

/** Reads a small JSON body (the app runs with bodyParser off). Hard size cap; JSON content type required when a body is present. */
async function readJsonBody(req: Request): Promise<unknown> {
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

/** Parses and validates a body with a strict Zod schema (400 validation_failed with the failing paths). */
export async function parseBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
  const raw = await readJsonBody(req);
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new ProblemException(400, 'validation_failed', 'request body is invalid', {}, { errors: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return r.data;
}
