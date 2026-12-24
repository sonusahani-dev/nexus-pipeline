import { Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LIMITS } from '@nexus/shared';
import { CredentialGate } from './credential-gate.service.js';
import { ProblemException } from '../platform/index.js';
import { readRequestBody, inflateBody } from './body.js';
import { AdmissionService, type Admission } from './admission.service.js';
import { IngestService } from './ingest.service.js';

const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,128}$/;

/**
 * POST /api/v1/ingest/events: the order of checks is deliberate (cheapest and most privileged first, nothing is read
 * before authentication, the declared size is checked before the body is read). Any early rejection closes the connection
 * (see ProblemFilter).
 */
@Controller('ingest')
export class IngestController {
  constructor(@Inject(CredentialGate) private readonly gate: CredentialGate, @Inject(IngestService) private readonly ingest: IngestService, @Inject(AdmissionService) private readonly admission: AdmissionService) {}

  @Post('events')
  @HttpCode(202)
  async events(@Req() req: Request, @Res() res: Response): Promise<void> {
    const cred = await this.gate.authenticate(req); // per-IP gate BEFORE any key lookup or DB work, then the Bearer key (shared with the OTLP receiver)
    // Admission order (docs/INGEST-ADMISSION.md): authenticate -> in-flight cap + pool pressure -> cheap checks ->
    // queue high-water, request gate, exhausted quota -> read body -> event buckets + quota reservation -> durable accept.
    const slot = this.admission.enter();
    let adm: Admission | undefined;
    try {
      const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (ct !== 'application/json') throw new ProblemException(415, 'unsupported_media_type', 'content-type must be application/json');

      const idem = req.headers['idempotency-key'];
      if (idem !== undefined && (typeof idem !== 'string' || !IDEMPOTENCY_KEY.test(idem))) throw new ProblemException(400, 'invalid_idempotency_key', `Idempotency-Key must be 1-${LIMITS.maxIdempotencyKeyLength} printable ASCII characters`);

      await this.admission.preBody(cred);

      const raw = await readRequestBody(req);
      const body = inflateBody(raw, req.headers['content-encoding'] as string | undefined);

      let parsed: unknown;
      try { parsed = JSON.parse(body.toString('utf8')); } catch { throw new ProblemException(400, 'malformed_json', 'request body is not valid JSON'); }
      const doc = parsed as { schema_version?: unknown; events?: unknown };
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(doc.events)) throw new ProblemException(400, 'malformed_request', 'body must be an object with an "events" array');
      if (doc.schema_version !== 1) throw new ProblemException(422, 'unsupported_schema_version', 'schema_version must be 1');
      if (doc.events.length > LIMITS.maxEventsPerRequest) throw new ProblemException(422, 'too_many_events', `at most ${LIMITS.maxEventsPerRequest} events per request`);

      this.ingest.assertScope(doc.events, cred);
      if (doc.events.length > 0) adm = await this.admission.admitEvents(cred, doc.events.length);
      const result = await this.ingest.accept(cred, doc.events, raw, idem as string | undefined);
      if (adm) { this.admission.commit(adm, { accepted: result.accepted, rejected: result.rejected.length, duplicate: result.duplicate === true, bytes: raw.length }); res.set(adm.headers); }
      res.status(202).json(result);
    } catch (e) {
      if (adm) this.admission.release(adm);
      throw e;
    } finally {
      slot.release();
    }
  }
}
