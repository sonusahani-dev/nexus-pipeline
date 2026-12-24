import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { OrgScoped, type AuthedRequest } from '../platform/index.js';
import { DeploymentsReadService } from './deployments-read.service.js';

/**
 * Deployment read API (plan B2.3). Session + membership + `deployment.read` (viewer and above); the tenant is the VALIDATED membership organization,
 * never a URL or query value. There is deliberately NO write route: deployments are recorded through ingestion only (FD-12).
 */
@Controller('orgs/:orgId/deployments')
@OrgScoped('deployment.read')
export class DeploymentsController {
  constructor(@Inject(DeploymentsReadService) private readonly deployments: DeploymentsReadService) {}

  @Get()
  list(@Req() req: AuthedRequest, @Query() q: Record<string, unknown>) {
    return this.deployments.list(req.org!.organizationId, { project: q.project, environment: q.environment, service: q.service, release: q.release, status: q.status, from: q.from, to: q.to, limit: q.limit, cursor: q.cursor });
  }

  @Get(':id')
  detail(@Req() req: AuthedRequest, @Param('id') id: string) { return this.deployments.detail(req.org!.organizationId, id); }

  @Get(':id/impact')
  impact(@Req() req: AuthedRequest, @Param('id') id: string, @Query('window_minutes') windowMinutes?: unknown) {
    return this.deployments.impact(req.org!.organizationId, id, windowMinutes);
  }
}

/** Plan B2.3 last row: release history. Same guard and tenant rules as the deployments controller; read only. */
@Controller('orgs/:orgId/releases')
@OrgScoped('deployment.read')
export class ReleasesController {
  constructor(@Inject(DeploymentsReadService) private readonly deployments: DeploymentsReadService) {}

  @Get()
  list(@Req() req: AuthedRequest, @Query() q: Record<string, unknown>) {
    return this.deployments.releases(req.org!.organizationId, { project: q.project, environment: q.environment, limit: q.limit, cursor: q.cursor });
  }
}
