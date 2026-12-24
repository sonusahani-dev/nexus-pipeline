import { gunzipSync } from 'node:zlib';
import type { Request } from 'express';
import { LIMITS } from '@nexus/shared';
import { ProblemException } from '../platform/index.js';

/**
 * Reads the compressed body with a hard cap. The declared Content-Length is checked BEFORE reading anything, otherwise the
 * client keeps uploading into a connection we are about to close (spike S-2 finding F-S2-2). Chunked bodies are capped while reading.
 */
export async function readRequestBody(req: Request, maxBytes: number = LIMITS.maxCompressedBytes): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge(`compressed body exceeds ${maxBytes} bytes`);
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    n += (chunk as Buffer).length;
    if (n > maxBytes) throw tooLarge(`compressed body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** gzip only; decompression is bounded (zip-bomb guard: a 50 MiB bomb is ~50 KB on the wire). */
export function inflateBody(raw: Buffer, encoding: string | undefined, maxOut: number = LIMITS.maxDecompressedBytes): Buffer {
  const enc = (encoding ?? 'identity').toLowerCase();
  if (enc === 'identity') {
    if (raw.length > maxOut) throw tooLarge(`body exceeds ${maxOut} bytes`);
    return raw;
  }
  if (enc !== 'gzip') throw new ProblemException(415, 'unsupported_encoding', `content-encoding ${enc} is not supported (gzip or identity)`);
  try {
    return gunzipSync(raw, { maxOutputLength: maxOut });
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge(`decompressed body exceeds ${maxOut} bytes`);
    throw new ProblemException(400, 'bad_encoding', 'invalid gzip stream');
  }
}

const tooLarge = (detail: string) => new ProblemException(413, 'payload_too_large', detail);
