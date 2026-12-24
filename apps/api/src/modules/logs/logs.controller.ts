import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { OrgScoped, type AuthedRequest } from '../platform/index.js';
import { LogsReadService } from './logs-read.service.js';

/**
 * Log explorer read API. Session + membership + `event.read` (platform OrgScoped); the tenant is the VALIDATED membership's organization,
 * never a URL or query value. There is no histogram route: it is blocked on the S-4 decision (FD-4).
 */
@Controller('orgs/:orgId/logs')
@OrgScoped('event.read')
export class LogsController {
  constructor(@Inject(LogsReadService) private readonly logs: LogsReadService) {}

  @Get()
  list(@Req() req: AuthedRequest, @Query() query: Record<string, unknown>) {
    return this.logs.list(req.org!.organizationId, { project: query.project, environment: query.environment, from: query.from, to: query.to, q: query.q, limit: query.limit, cursor: query.cursor });
  }

  @Get(':id')
  detail(@Req() req: AuthedRequest, @Param('id') id: string, @Query('occurred_at') occurredAt?: unknown) {
    return this.logs.detail(req.org!.organizationId, id, occurredAt);
  }
}
