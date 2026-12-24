import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { parseBody } from './http.js';
import { createRuleSchema, testRuleSchema, updateRuleSchema } from './rules.schemas.js';
import { RulesService, type Actor } from './rules.service.js';

/** Identity of the actor comes ONLY from the validated session and membership (req.auth / req.org), never from the URL or the body. */
const actor = (req: AuthedRequest): Actor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) });

/** Rules management API (plan A2.3). `rule.read` is viewer+, `rule.manage` is admin+ (FD-12). Channel routes belong to task 3.13. */
@Controller('orgs/:orgId/rules')
export class RulesController {
  constructor(@Inject(RulesService) private readonly rules: RulesService) {}

  @Get() @OrgScoped('rule.read')
  list(
    @Req() req: AuthedRequest,
    @Query('project_id') projectId?: string, @Query('environment_id') environmentId?: string, @Query('service_id') serviceId?: string,
    @Query('condition_type') conditionType?: string, @Query('enabled') enabled?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string,
  ) {
    return this.rules.list(req.org!.organizationId, {
      ...(projectId !== undefined ? { projectId } : {}), ...(environmentId !== undefined ? { environmentId } : {}), ...(serviceId !== undefined ? { serviceId } : {}),
      ...(conditionType !== undefined ? { conditionType } : {}), ...(enabled !== undefined ? { enabled } : {}), ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  @Post() @HttpCode(201) @OrgScoped('rule.manage')
  async create(@Req() req: AuthedRequest) { return this.rules.create(actor(req), await parseBody(req as Request, createRuleSchema)); }

  @Get(':ruleId') @OrgScoped('rule.read')
  get(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string) { return this.rules.get(req.org!.organizationId, ruleId); }

  @Patch(':ruleId') @OrgScoped('rule.manage')
  async update(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string) { return this.rules.update(actor(req), ruleId, await parseBody(req as Request, updateRuleSchema)); }

  @Delete(':ruleId') @HttpCode(204) @OrgScoped('rule.manage')
  async remove(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string): Promise<void> { await this.rules.remove(actor(req), ruleId); }

  @Post(':ruleId/test') @HttpCode(200) @OrgScoped('rule.manage')
  async test(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string) { return this.rules.test(req.org!.organizationId, ruleId, await parseBody(req as Request, testRuleSchema)); }

  @Get(':ruleId/firings') @OrgScoped('rule.read')
  firings(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string, @Query('environment_id') environmentId?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.rules.firings(req.org!.organizationId, ruleId, { ...(environmentId !== undefined ? { environmentId } : {}), ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}) });
  }
}
