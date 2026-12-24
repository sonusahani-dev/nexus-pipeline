import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { idempotencyKey, parseBody } from './http.js';
import { assigneeSchema, commentSchema, createIncidentSchema, patchIncidentSchema, suppressSchema, transitionSchema, unsuppressSchema } from './incidents.schemas.js';
import { IncidentsService, type Actor, type ListQuery } from './incidents.service.js';

/** The tenant, the user and the role come ONLY from the validated session and membership (req.auth / req.org), never from the URL or a body. */
const actor = (req: AuthedRequest): Actor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, role: req.org!.role, audit: auditRequestInfo(req) });

/** Incident lifecycle API (plan A1.3). Reads need incident.read, mutations incident.manage; deleting someone else's comment additionally needs incident.moderate (enforced in the service). */
@Controller('orgs/:orgId/incidents')
export class IncidentsController {
  constructor(@Inject(IncidentsService) private readonly incidents: IncidentsService) {}

  @Get() @OrgScoped('incident.read')
  list(@Req() req: AuthedRequest, @Query() query: ListQuery) { return this.incidents.list(req.org!.organizationId, req.auth!.userId, query); }

  // Declared before ':id' so that 'summary' is never captured as an id.
  @Get('summary') @OrgScoped('incident.read')
  summary(@Req() req: AuthedRequest, @Query('project_id') projectId?: string, @Query('environment_id') environmentId?: string) {
    return this.incidents.summary(req.org!.organizationId, { ...(projectId ? { project_id: projectId } : {}), ...(environmentId ? { environment_id: environmentId } : {}) });
  }

  @Post() @HttpCode(201) @OrgScoped('incident.manage')
  async create(@Req() req: AuthedRequest) { return this.incidents.create(actor(req), await parseBody(req as Request, createIncidentSchema), idempotencyKey(req as Request)); }

  @Get(':id') @OrgScoped('incident.read')
  get(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.get(req.org!.organizationId, id); }

  @Patch(':id') @OrgScoped('incident.manage')
  async patch(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.patch(actor(req), id, await parseBody(req as Request, patchIncidentSchema)); }

  @Post(':id/transitions') @HttpCode(200) @OrgScoped('incident.manage')
  async transition(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.transition(actor(req), id, await parseBody(req as Request, transitionSchema)); }

  @Put(':id/assignee') @OrgScoped('incident.manage')
  async assign(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.assign(actor(req), id, await parseBody(req as Request, assigneeSchema)); }

  @Post(':id/suppression') @HttpCode(200) @OrgScoped('incident.manage')
  async suppress(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.suppress(actor(req), id, await parseBody(req as Request, suppressSchema)); }

  @Delete(':id/suppression') @HttpCode(200) @OrgScoped('incident.manage')
  async unsuppress(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.unsuppress(actor(req), id, await parseBody(req as Request, unsuppressSchema)); }

  @Get(':id/timeline') @OrgScoped('incident.read')
  timeline(@Req() req: AuthedRequest, @Param('id') id: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.incidents.timeline(req.org!.organizationId, id, { ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}) });
  }

  @Get(':id/links') @OrgScoped('incident.read')
  links(@Req() req: AuthedRequest, @Param('id') id: string, @Query('kind') kind?: string, @Query('include_removed') includeRemoved?: string) {
    return this.incidents.links(req.org!.organizationId, id, { ...(kind !== undefined ? { kind } : {}), ...(includeRemoved !== undefined ? { include_removed: includeRemoved } : {}) });
  }

  @Get(':id/comments') @OrgScoped('incident.read')
  comments(@Req() req: AuthedRequest, @Param('id') id: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.incidents.comments(req.org!.organizationId, id, { ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}) });
  }

  @Post(':id/comments') @HttpCode(201) @OrgScoped('incident.manage')
  async addComment(@Req() req: AuthedRequest, @Param('id') id: string) { return this.incidents.addComment(actor(req), id, await parseBody(req as Request, commentSchema), idempotencyKey(req as Request)); }

  @Patch(':id/comments/:commentId') @OrgScoped('incident.manage')
  async editComment(@Req() req: AuthedRequest, @Param('id') id: string, @Param('commentId') commentId: string) { return this.incidents.editComment(actor(req), id, commentId, await parseBody(req as Request, commentSchema)); }

  @Delete(':id/comments/:commentId') @HttpCode(204) @OrgScoped('incident.manage')
  async deleteComment(@Req() req: AuthedRequest, @Param('id') id: string, @Param('commentId') commentId: string): Promise<void> { await this.incidents.deleteComment(actor(req), id, commentId); }
}
