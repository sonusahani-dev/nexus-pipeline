import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ApiKeyService, type Credential } from '../catalog/index.js';
import { ProblemException } from '../platform/index.js';
import { AdmissionService } from './admission.service.js';

/**
 * The first two steps of every credential-scoped ingestion route (extracted from IngestController so the OTLP receiver shares them
 * instead of duplicating admission): the per-IP gate BEFORE any key lookup or DB work, then authentication. Nothing about the body is
 * read or decoded before this returns. A 401 is charged to the client IP's failed-auth budget.
 */
@Injectable()
export class CredentialGate {
  constructor(@Inject(ApiKeyService) private readonly keys: ApiKeyService, @Inject(AdmissionService) private readonly admission: AdmissionService) {}

  async authenticate(req: Request): Promise<Credential> {
    const r = req as Request & { clientIp?: string; clientIpSource?: string };
    this.admission.admitIp(r.clientIp, r.clientIpSource);
    try {
      return await this.keys.authenticate(req.headers.authorization);
    } catch (e) {
      if (e instanceof ProblemException && e.httpStatus === 401) { this.admission.countUnauthorized(); this.admission.recordAuthFailure(r.clientIp, r.clientIpSource); }
      throw e;
    }
  }
}
