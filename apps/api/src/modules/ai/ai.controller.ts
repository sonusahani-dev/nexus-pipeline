// AI Investigation REST Controller (ADR-006, AI-GOVERNANCE).
import { Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OrgScoped, ProblemException, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { AiService, type AiActor } from './ai.service.js';

const decisionBodySchema = z.object({ note: z.string().max(500).optional() }).strict();

const actorOf = (req: AuthedRequest): AiActor => ({
  userId: req.auth!.userId,
  organizationId: req.org!.organizationId,
  audit: auditRequestInfo(req),
});

@Controller('orgs/:orgId')
export class AiController {
  constructor(@Inject(AiService) private readonly ai: AiService) {}

  @Post('incidents/:id/investigate')
  @HttpCode(202)
  @OrgScoped('incident.manage')
  investigate(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.ai.startInvestigation(actorOf(req), id);
  }

  @Get('incidents/:id/investigations')
  @OrgScoped('incident.read')
  listForIncident(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.ai.listForIncident(req.org!.organizationId, id);
  }

  @Get('investigations/:id')
  @OrgScoped('incident.read')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.ai.getInvestigation(req.org!.organizationId, id);
  }

  @Post('investigations/:id/cancel')
  @HttpCode(200)
  @OrgScoped('incident.manage')
  cancel(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.ai.cancelInvestigation(actorOf(req), id);
  }

  @Post('recommendations/:id/approve')
  @HttpCode(200)
  @OrgScoped('incident.manage')
  approve(@Req() req: AuthedRequest, @Param('id') id: string) {
    const body = parseOptionalBody(req as Request);
    return this.ai.decideRecommendation(actorOf(req), id, 'approved', body.note);
  }

  @Post('recommendations/:id/reject')
  @HttpCode(200)
  @OrgScoped('incident.manage')
  reject(@Req() req: AuthedRequest, @Param('id') id: string) {
    const body = parseOptionalBody(req as Request);
    return this.ai.decideRecommendation(actorOf(req), id, 'rejected', body.note);
  }
}

function parseOptionalBody(req: Request): { note?: string } {
  const raw = req.body ?? {};
  const parsed = decisionBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProblemException(400, 'validation_failed', 'invalid recommendation decision payload');
  }
  return parsed.data;
}
