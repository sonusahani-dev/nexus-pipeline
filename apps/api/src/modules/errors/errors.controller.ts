import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { isUuid } from '@nexus/database';
import { OrgScoped, ProblemException, type AuthedRequest } from '../platform/index.js';
import { ErrorsReadService } from './errors-read.service.js';

/**
 * Errors dashboard read API. Requires a valid session and a membership holding `error.read` in the organization (platform
 * OrgScoped). The tenant is taken from the VALIDATED membership (req.org), not from the URL parameter.
 */
@Controller('orgs/:orgId/errors')
@OrgScoped('error.read')
export class ErrorsController {
  constructor(@Inject(ErrorsReadService) private readonly errors: ErrorsReadService) {}

  @Get()
  list(@Req() req: AuthedRequest, @Query('limit') limit?: string, @Query('cursor') cursor?: string, @Query('status') status?: string) {
    return this.errors.list(req.org!.organizationId, { ...(limit ? { limit: Number(limit) } : {}), ...(cursor ? { cursor } : {}), ...(status ? { status } : {}) });
  }

  @Get(':id')
  detail(@Req() req: AuthedRequest, @Param('id') id: string) {
    if (!isUuid(id)) throw new ProblemException(404, 'not_found', 'resource not found');
    return this.errors.detail(req.org!.organizationId, id);
  }
}
