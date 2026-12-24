import { createHash } from 'node:crypto';
import { Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LIMITS } from '@nexus/shared';
import { CLOCK, ProblemException, type Clock } from '../../platform/index.js';
import { AdmissionService, type Admission } from '../admission.service.js';
import { readRequestBody, inflateBody } from '../body.js';
import { CredentialGate } from '../credential-gate.service.js';
import { OtlpDecodeError, OtlpLimitError } from './errors.js';
import { mapLogs, mapMetrics, type MappedBatch } from './map.js';
import { OTLP_CHUNK, OtlpDecoder, OtlpService, OtlpTally, type Encoding } from './otlp.service.js';
import { encodeProtobufResponse, jsonResponse, type Signal } from './response.js';

const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,128}$/;

/**
 * Credential-scoped OTLP/HTTP receiver (tier 1, task 3.3): POST /api/v1/otlp/v1/logs and /metrics. The order of checks mirrors
 * POST /ingest/events and is deliberate: per-IP gate and Bearer authentication first (nothing of the body is read or decoded before),
 * concurrency and pool pressure, content type, queue high-water and the per-credential request gate, then the declared Content-Length
 * and the capped body read, gzip with the decompression cap, decode, map, event admission and the existing accept() path.
 * Any early 4xx/5xx closes the connection (spike S-2 finding F-S2-2).
 */
@Controller('otlp/v1')
export class OtlpController {
  constructor(
    @Inject(CredentialGate) private readonly gate: CredentialGate,
    @Inject(AdmissionService) private readonly admission: AdmissionService,
    @Inject(OtlpDecoder) private readonly decoder: OtlpDecoder,
    @Inject(OtlpService) private readonly otlp: OtlpService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Post('logs')
  @HttpCode(200)
  logs(@Req() req: Request, @Res() res: Response): Promise<void> { return this.handle('logs', req, res); }

  @Post('metrics')
  @HttpCode(200)
  metrics(@Req() req: Request, @Res() res: Response): Promise<void> { return this.handle('metrics', req, res); }

  private async handle(signal: Signal, req: Request, res: Response): Promise<void> {
    try {
      await this.run(signal, req, res);
    } catch (e) {
      if (e instanceof ProblemException && e.httpStatus >= 400) res.setHeader('connection', 'close');
      throw e;
    }
  }

  private async run(signal: Signal, req: Request, res: Response): Promise<void> {
    const cred = await this.gate.authenticate(req);
    const slot = this.admission.enter();
    let adm: Admission | undefined;
    try {
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      const encoding: Encoding | undefined = ct === 'application/x-protobuf' ? 'protobuf' : ct === 'application/json' ? 'json' : undefined;
      if (!encoding) throw new ProblemException(415, 'unsupported_media_type', 'content-type must be application/x-protobuf or application/json');

      const idem = req.headers['idempotency-key'];
      if (idem !== undefined && (typeof idem !== 'string' || !IDEMPOTENCY_KEY.test(idem))) throw new ProblemException(400, 'invalid_idempotency_key', `Idempotency-Key must be 1-${LIMITS.maxIdempotencyKeyLength} printable ASCII characters`);

      await this.admission.preBody(cred);

      const raw = await readRequestBody(req);
      const body = inflateBody(raw, req.headers['content-encoding'] as string | undefined);

      const receivedAt = new Date(this.clock.now());
      // Request key: the Idempotency-Key header if present, else the hash of the DECOMPRESSED body (identical retries, with or without gzip, map to the same ids).
      const requestKey = createHash('sha256').update(`${signal}:`).update(typeof idem === 'string' ? `k:${idem}` : body).digest('hex');
      let batch: MappedBatch;
      try {
        batch = signal === 'logs'
          ? mapLogs(this.decoder.decodeLogs(body, encoding), requestKey, receivedAt)
          : mapMetrics(this.decoder.decodeMetrics(body, encoding), requestKey, receivedAt);
      } catch (e) {
        if (e instanceof OtlpLimitError) throw new ProblemException(413, 'payload_too_large', e.message);
        if (e instanceof OtlpDecodeError) throw new ProblemException(400, 'malformed_otlp', `malformed OTLP ${encoding === 'json' ? 'JSON' : 'protobuf'} request: ${e.message}`);
        throw e;
      }

      // Admission per chunk of 100 events: a single bucket can never hold more than its burst, so admitting a whole 512-record exporter
      // batch at once would be refused forever. A chunk after the first that hits a rate limit is reported as rejected records in the
      // 200 partialSuccess (the first chunk's progress is kept); the first chunk failing is a retryable 429 as on /ingest/events.
      const tally = new OtlpTally(batch.rejections);
      let headers: Record<string, string> | undefined;
      for (let i = 0, off = 0; off < batch.events.length; i++, off += OTLP_CHUNK) {
        const chunk = batch.events.slice(off, off + OTLP_CHUNK);
        try {
          adm = await this.admission.admitEvents(cred, chunk.length);
        } catch (e) {
          if (i > 0 && e instanceof ProblemException && e.httpStatus === 429) { tally.reject(`${e.code}: ${e.message}; ${batch.events.length - off} records were not accepted, retry them later or send smaller batches`, batch.events.length - off); break; }
          throw e;
        }
        const before = tally.rejected;
        let stored: number;
        try { stored = await this.otlp.acceptChunk(cred, signal, chunk, requestKey, i, tally); } catch (e) { this.admission.release(adm); adm = undefined; throw e; }
        this.admission.commit(adm, { accepted: stored, rejected: tally.rejected - before, duplicate: false, bytes: i === 0 ? raw.length : 0 });
        headers ??= adm.headers;
        adm = undefined;
      }
      if (headers) res.set(headers);
      const out = { duplicate: tally.duplicate, partial: tally.partial };
      if (out.duplicate) res.setHeader('x-nexus-duplicate', 'true');
      if (encoding === 'protobuf') res.status(200).type('application/x-protobuf').send(encodeProtobufResponse(out.partial));
      else res.status(200).json(jsonResponse(signal, out.partial));
    } catch (e) {
      if (adm) this.admission.release(adm);
      throw e;
    } finally {
      slot.release();
    }
  }
}
