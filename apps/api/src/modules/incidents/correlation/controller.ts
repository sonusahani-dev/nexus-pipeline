import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../../platform/index.js';
import { parseBody } from '../http.js';
import { CorrelationService, addLinkSchema, type LinkActor } from './correlation.service.js';

const actor = (req: AuthedRequest): LinkActor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) });

/** A3 link endpoints (plan A3.5). `GET :id/links` (read) lives in the lifecycle controller (task 3.9). Reads need incident.read, link changes incident.manage. */
@Controller('orgs/:orgId/incidents')
export class CorrelationController {
  constructor(@Inject(CorrelationService) private readonly correlation: CorrelationService) {}

  @Get(':id/related-candidates') @OrgScoped('incident.read')
  related(@Req() req: AuthedRequest, @Param('id') id: string, @Query('limit') limit?: string) { return this.correlation.relatedCandidates(req.org!.organizationId, id, limit); }

  @Post(':id/links') @HttpCode(201) @OrgScoped('incident.manage')
  async add(@Req() req: AuthedRequest, @Param('id') id: string) { return this.correlation.addLink(actor(req), id, await parseBody(req as Request, addLinkSchema)); }

  @Delete(':id/links/:linkId') @HttpCode(204) @OrgScoped('incident.manage')
  async remove(@Req() req: AuthedRequest, @Param('id') id: string, @Param('linkId') linkId: string): Promise<void> { await this.correlation.removeLink(actor(req), id, linkId); }
}
