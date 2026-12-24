import { createHash } from 'node:crypto';
import { Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LIMITS, findTenancyFields, uuidv7 } from '@nexus/shared';
import { CLOCK, ProblemException, type Clock } from '../platform/index.js';
import { AdmissionService, type Admission } from './admission.service.js';
import { readRequestBody, inflateBody } from './body.js';
import { CredentialGate } from './credential-gate.service.js';
import { IngestService, type RejectedEvent } from './ingest.service.js';

const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,128}$/;
/** Same literal as deployments' PROJECT_WIDE_SERVICE (ingest may not import deployments; a test pins the equality). */
const PROJECT_WIDE_SERVICE = '__project__';
const ALLOWED = new Set(['release', 'status', 'service', 'commit_sha', 'repository', 'previous_release', 'url', 'occurred_at']);
// Bounds of the deployments columns (migration 0011), tighter than the shared wire schema for these fields.
const MAX = { release: 128, repository: 256, previous_release: 128, url: 2048 } as const;

/** A UUID derived from the request key (stable across retries), so a retried CI call can never create a second event. */
function derivedEventId(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * POST /api/v1/ingest/deployments: the thin CI adapter (plan B2.3). It converts `{ release, status, service?, commit_sha?, repository?, previous_release?,
 * url?, occurred_at? }` into a ONE-event `deployment` envelope and sends it through the IDENTICAL IngestService.accept() path: same credential gate and
 * admission order as /ingest/events, same tenancy rule (a repeated tenancy field must match the credential, else 403 credential_scope_mismatch), same
 * Idempotency-Key handling, inbox, queue, clock policy and scrubbing. No separate storage path. The environment comes from the credential. Per-event
 * validation failures are reported exactly like /ingest/events (202 with a `rejected` entry, accepted 0).
 */
@Controller('ingest')
export class DeploymentsAdapterController {
  constructor(
    @Inject(CredentialGate) private readonly gate: CredentialGate,
    @Inject(IngestService) private readonly ingest: IngestService,
    @Inject(AdmissionService) private readonly admission: AdmissionService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Post('deployments')
  @HttpCode(202)
  async record(@Req() req: Request, @Res() res: Response): Promise<void> {
    const cred = await this.gate.authenticate(req);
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
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ProblemException(400, 'malformed_request', 'body must be a JSON object');
      const doc = parsed as Record<string, unknown>;

      // Tenancy fields may be repeated only if they match the credential (SDK-SPEC 2.2); a mismatch rejects the request. They are then dropped.
      this.ingest.assertScope([doc], cred);
      const tenancy = new Set(findTenancyFields(doc));
      for (const k of Object.keys(doc)) if (!ALLOWED.has(k) && !tenancy.has(k)) throw new ProblemException(400, 'malformed_request', `unknown field "${k}"`);

      const bad = this.validate(doc);
      if (bad) { res.status(202).json({ request_id: uuidv7(), accepted: 0, rejected: [bad] }); return; }

      const seed = `deploy:${cred.projectId}:${cred.environmentId}:${typeof idem === 'string' ? `k:${idem}` : `b:${createHash('sha256').update(raw).digest('hex')}`}`;
      const envelope = {
        schema_version: 1, event_id: derivedEventId(seed), event_type: 'deployment',
        occurred_at: typeof doc.occurred_at === 'string' ? doc.occurred_at : new Date(this.clock.now()).toISOString(),
        service: { name: typeof doc.service === 'string' && doc.service.length > 0 ? doc.service : PROJECT_WIDE_SERVICE },
        release: doc.release,
        payload: {
          release: doc.release, status: doc.status,
          ...(doc.commit_sha !== undefined ? { commit_sha: doc.commit_sha } : {}), ...(doc.repository !== undefined ? { repository: doc.repository } : {}),
          ...(doc.previous_release !== undefined ? { previous_release: doc.previous_release } : {}), ...(doc.url !== undefined ? { url: doc.url } : {}),
        },
        sdk: { name: 'nexus-deployments-adapter', version: '1' },
      };
      adm = await this.admission.admitEvents(cred, 1);
      const result = await this.ingest.accept(cred, [envelope], raw, idem as string | undefined);
      this.admission.commit(adm, { accepted: result.accepted, rejected: result.rejected.length, duplicate: result.duplicate === true, bytes: raw.length });
      res.set(adm.headers);
      res.status(202).json(result);
    } catch (e) {
      if (adm) this.admission.release(adm);
      throw e;
    } finally {
      slot.release();
    }
  }

  /** Adapter-level checks (types and the column bounds); everything else (status enum, sha format, http(s) url, clock) is the shared normalizer's job. */
  private validate(d: Record<string, unknown>): RejectedEvent | null {
    const fail = (message: string): RejectedEvent => ({ index: 0, code: 'schema_invalid', message });
    if (typeof d.release !== 'string' || d.release.length < 1) return fail('release: expected a non-empty string');
    if (d.release.length > MAX.release) return fail(`release: at most ${MAX.release} characters`);
    if (typeof d.status !== 'string') return fail('status: expected a string');
    for (const k of ['service', 'commit_sha', 'repository', 'previous_release', 'url', 'occurred_at'] as const) {
      if (d[k] !== undefined && typeof d[k] !== 'string') return fail(`${k}: expected a string`);
    }
    if (typeof d.service === 'string' && d.service.length > 200) return fail('service: at most 200 characters');
    for (const k of ['repository', 'previous_release', 'url'] as const) {
      if (typeof d[k] === 'string' && (d[k] as string).length > MAX[k]) return fail(`${k}: at most ${MAX[k]} characters`);
    }
    return null;
  }
}
