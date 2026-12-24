import type { Request } from 'express';
import { z } from 'zod';
import { ProblemException } from '../platform/index.js';

const MAX_BODY = 16 * 1024;

/** Reads and validates a small JSON body (the app runs with bodyParser off). Unknown fields are rejected by the (strict) schema. */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const ct = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) throw new ProblemException(415, 'unsupported_media_type', 'content-type must be application/json');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY) throw new ProblemException(413, 'payload_too_large', `body exceeds ${MAX_BODY} bytes`);
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    n += (chunk as Buffer).length;
    if (n > MAX_BODY) throw new ProblemException(413, 'payload_too_large', `body exceeds ${MAX_BODY} bytes`);
    chunks.push(chunk as Buffer);
  }
  let doc: unknown;
  try { doc = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProblemException(400, 'invalid_json', 'request body is not valid JSON'); }
  const r = schema.safeParse(doc);
  if (!r.success) {
    // Field paths and messages only: never echo submitted values (they may be passwords or tokens).
    const issues = r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new ProblemException(422, 'validation_failed', 'request validation failed', {}, { errors: issues });
  }
  return r.data;
}
