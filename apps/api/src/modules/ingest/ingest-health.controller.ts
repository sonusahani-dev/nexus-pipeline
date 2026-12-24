import { timingSafeEqual } from 'node:crypto';
import { Controller, Get, Inject, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CLOCK, CONFIG, ProblemException, type AppConfig, type Clock } from '../platform/index.js';
import { AdmissionService } from './admission.service.js';

/**
 * GET /api/v1/health/ingest: AGGREGATE operational counters for operators (no tenant identifiers, no secrets).
 * Access: set NEXUS_INGEST_METRICS_TOKEN to require `Authorization: Bearer <token>`; without a token the endpoint is open in
 * development/test and answers 404 when NODE_ENV=production (disabled rather than public).
 */
@Controller('health')
export class IngestHealthController {
  constructor(@Inject(AdmissionService) private readonly admission: AdmissionService, @Inject(CLOCK) private readonly clock: Clock, @Inject(CONFIG) private readonly config: AppConfig) {}

  @Get('ingest')
  snapshot(@Req() req: Request) {
    const token = process.env.NEXUS_INGEST_METRICS_TOKEN;
    if (token) {
      const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
      const a = Buffer.from(m?.[1] ?? ''); const b = Buffer.from(token);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ProblemException(401, 'unauthorized', 'metrics token required', { 'www-authenticate': 'Bearer' });
    } else if (this.config.nodeEnv === 'production') {
      throw new ProblemException(404, 'not_found', 'Not Found');
    }
    const c = this.admission.counters;
    const q = this.admission.queueState;
    const f = this.admission.usage.status;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    return {
      status: q.overloaded ? 'shedding' : 'ok',
      time: new Date(this.clock.now()).toISOString(),
      accepted: { requests: c.requestsAccepted, events: c.eventsAccepted },
      rejected: { requests: c.requestsRejected, events: c.eventsRejected },
      queue: { depth: q.depth, overloaded: q.overloaded, highWater: this.admission.cfg.queueHighWater, lowWater: this.admission.cfg.queueLowWater, lastError: q.lastError },
      ipGate: { authFailures: c.ipAuthFailures, trackedAddresses: this.admission.ipEntryCount },
      inFlight: this.admission.inFlightCount,
      maxInFlight: this.admission.cfg.maxInFlight,
      buckets: this.admission.bucketCount,
      usageFlush: { lastAt: iso(f.lastFlushAt), lastError: f.lastError, lastErrorAt: iso(f.lastErrorAt), pendingRows: f.pendingRows },
    };
  }
}
