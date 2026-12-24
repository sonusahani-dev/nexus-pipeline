import { Controller, Get, Inject, Query, Req } from '@nestjs/common';
import { OrgScoped, type AuthedRequest } from '../platform/index.js';
import { MetricsReadService } from './metrics-read.service.js';

/**
 * Metrics read API. Session + membership + `event.read` (owner decision Q5: metrics reuse event.read); the tenant is the VALIDATED membership's
 * organization, never a URL or query value. Structured parameters only: no query language.
 */
@Controller('orgs/:orgId/metrics')
@OrgScoped('event.read')
export class MetricsController {
  constructor(@Inject(MetricsReadService) private readonly metrics: MetricsReadService) {}

  @Get('series')
  series(@Req() req: AuthedRequest, @Query() query: Record<string, unknown>) {
    return this.metrics.listSeries(req.org!.organizationId, query);
  }

  @Get('query')
  query(@Req() req: AuthedRequest, @Query() query: Record<string, unknown>) {
    return this.metrics.query(req.org!.organizationId, query);
  }
}
