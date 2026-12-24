import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OrgScoped, ProblemException, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { IntegrationsService, type IntegrationActor } from './integrations.service.js';

const connectSchema = z
  .object({
    kind: z.enum(['github', 'slack']),
    name: z.string().trim().min(1).max(80),
    repository: z.string().optional(),
    token: z.string().optional(),
    webhook_url: z.string().optional(),
  })
  .strict();

const compareSchema = z
  .object({
    deployment_id: z.string().optional(),
    repository: z.string().min(1),
    commit_sha: z.string().min(7),
    previous_sha: z.string().optional(),
    commit_summary: z.string().optional(),
    files_changed: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

const actorOf = (req: AuthedRequest): IntegrationActor => ({
  userId: req.auth!.userId,
  organizationId: req.org!.organizationId,
  audit: auditRequestInfo(req),
});

@Controller('orgs/:orgId/integrations')
export class IntegrationsController {
  constructor(@Inject(IntegrationsService) private readonly integrations: IntegrationsService) {}

  @Get()
  @OrgScoped('org.read')
  list(@Req() req: AuthedRequest) {
    return this.integrations.list(req.org!.organizationId);
  }

  @Post()
  @HttpCode(201)
  @OrgScoped('org.settings.update')
  connect(@Req() req: AuthedRequest) {
    const parsed = connectSchema.safeParse((req as Request).body ?? {});
    if (!parsed.success) throw new ProblemException(400, 'validation_failed', 'invalid integration payload');
    return this.integrations.connect(actorOf(req), parsed.data);
  }

  @Delete(':id')
  @HttpCode(200)
  @OrgScoped('org.settings.update')
  disconnect(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.integrations.disconnect(actorOf(req), id);
  }

  @Post('github/compare')
  @HttpCode(201)
  @OrgScoped('incident.manage')
  compare(@Req() req: AuthedRequest) {
    const parsed = compareSchema.safeParse((req as Request).body ?? {});
    if (!parsed.success) throw new ProblemException(400, 'validation_failed', 'invalid commit compare payload');
    return this.integrations.recordCommitContext(actorOf(req), parsed.data);
  }
}
