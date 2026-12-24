import type { Request } from 'express';
import { z } from 'zod';
import { ProblemException } from '../platform/index.js';

const MAX_BODY = 16 * 1024;

/**
 * Reads and validates a small JSON body. The app runs with bodyParser disabled, so the stream is read here with a hard cap.
 * If another layer already parsed the body (req.readableEnded), that value is used instead. Unknown fields are rejected by
 * the schemas (z.strictObject): the organization id is NEVER taken from a body.
 */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  if (req.readableEnded) {
    raw = (req as Request & { body?: unknown }).body;
  } else {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) throw new ProblemException(413, 'payload_too_large', 'request body too large');
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of req) {
      n += (chunk as Buffer).length;
      if (n > MAX_BODY) throw new ProblemException(413, 'payload_too_large', 'request body too large');
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.length === 0) raw = {};
    else { try { raw = JSON.parse(text); } catch { throw new ProblemException(400, 'malformed_json', 'request body is not valid JSON'); } }
  }
  return validate(schema, raw);
}

export function validate<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ProblemException(400, 'validation_failed', 'request validation failed', {}, { errors: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  return r.data;
}

/** PG error code through drizzle's error wrapping. */
export const pgCode = (e: unknown): string | undefined => {
  const x = e as { code?: string; cause?: { code?: string } };
  return x?.cause?.code ?? x?.code;
};
