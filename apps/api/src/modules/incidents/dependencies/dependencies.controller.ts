import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../../platform/index.js';
import { parseBody } from './body.js';
import { DependenciesService, declareSchema, patchSchema, type DependencyActor } from './dependencies.service.js';

/** The actor comes ONLY from the validated session and membership (req.auth / req.org), never from the URL or the body. */
const actor = (req: AuthedRequest): DependencyActor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) });

/** Service relationships (plan A4.3). Existing permissions only: project.read to read, project.manage to change. */
@Controller('orgs/:orgId/projects/:projectId')
export class DependenciesController {
  constructor(@Inject(DependenciesService) private readonly deps: DependenciesService) {}

  @Get('service-graph') @OrgScoped('project.read')
  graph(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Query('environment_id') environmentId?: string) {
    return this.deps.graph(req.org!.organizationId, projectId, typeof environmentId === 'string' ? environmentId : undefined);
  }

  @Post('service-dependencies') @HttpCode(201) @OrgScoped('project.manage')
  async declare(@Req() req: AuthedRequest, @Param('projectId') projectId: string) {
    return this.deps.declare(actor(req), projectId, await parseBody(req as Request, declareSchema));
  }

  @Patch('service-dependencies/:depId') @OrgScoped('project.manage')
  async patch(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Param('depId') depId: string) {
    return this.deps.patch(actor(req), projectId, depId, await parseBody(req as Request, patchSchema));
  }

  @Delete('service-dependencies/:depId') @HttpCode(204) @OrgScoped('project.manage')
  async remove(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Param('depId') depId: string): Promise<void> {
    await this.deps.removeDeclaration(actor(req), projectId, depId);
  }

  @Get('services/:serviceId/dependencies') @OrgScoped('project.read')
  forService(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Param('serviceId') serviceId: string) {
    return this.deps.forService(req.org!.organizationId, projectId, serviceId);
  }
}
