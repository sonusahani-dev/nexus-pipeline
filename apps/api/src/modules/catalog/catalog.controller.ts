import { Controller, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { ApiKeysAdminService, createKeySchema, rotateKeySchema } from './api-keys-admin.service.js';
import { clampLimit, parseBody } from './http.js';
import { ProjectsService, createProjectSchema, updateProjectSchema, type Actor } from './projects.service.js';

/** Identity of the actor comes ONLY from the validated session and membership (req.auth / req.org), never from URL or body. */
const actor = (req: AuthedRequest): Actor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) });
const noStore = <T>(req: AuthedRequest, body: T): T => { req.res?.setHeader('cache-control', 'no-store'); return body; };

@Controller('orgs/:orgId/projects')
export class ProjectsController {
  constructor(@Inject(ProjectsService) private readonly projects: ProjectsService) {}

  @Get() @OrgScoped('project.read')
  list(@Req() req: AuthedRequest, @Query('limit') limit?: string, @Query('cursor') cursor?: string) { return this.projects.list(req.org!.organizationId, clampLimit(limit), cursor); }

  @Post() @HttpCode(201) @OrgScoped('project.manage')
  async create(@Req() req: AuthedRequest) { return this.projects.create(actor(req), await parseBody(req as Request, createProjectSchema)); }

  @Get(':projectId') @OrgScoped('project.read')
  get(@Req() req: AuthedRequest, @Param('projectId') id: string) { return this.projects.get(req.org!.organizationId, id); }

  @Patch(':projectId') @OrgScoped('project.manage')
  async update(@Req() req: AuthedRequest, @Param('projectId') id: string) { return this.projects.update(actor(req), id, await parseBody(req as Request, updateProjectSchema)); }

  @Post(':projectId/archive') @HttpCode(200) @OrgScoped('project.manage')
  archive(@Req() req: AuthedRequest, @Param('projectId') id: string) { return this.projects.archive(actor(req), id); }
}

@Controller('orgs/:orgId/projects/:projectId/api-keys')
export class ApiKeysController {
  constructor(@Inject(ApiKeysAdminService) private readonly keys: ApiKeysAdminService) {}

  @Get() @OrgScoped('apikey.read')
  list(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) { return this.keys.list(req.org!.organizationId, projectId, clampLimit(limit), cursor); }

  /** One of two responses that ever contain a full key (the other is rotate). Not cacheable. */
  @Post() @HttpCode(201) @OrgScoped('apikey.create')
  async create(@Req() req: AuthedRequest, @Param('projectId') projectId: string) {
    const body = await parseBody(req as Request, createKeySchema);
    return noStore(req, await this.keys.create(actor(req), projectId, body));
  }

  @Post(':keyId/revoke') @HttpCode(200) @OrgScoped('apikey.revoke')
  revoke(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Param('keyId') keyId: string) { return this.keys.revoke(actor(req), projectId, keyId); }

  @Post(':keyId/rotate') @HttpCode(201) @OrgScoped('apikey.create')
  async rotate(@Req() req: AuthedRequest, @Param('projectId') projectId: string, @Param('keyId') keyId: string) {
    const body = await parseBody(req as Request, rotateKeySchema);
    return noStore(req, await this.keys.rotate(actor(req), projectId, keyId, body));
  }
}
