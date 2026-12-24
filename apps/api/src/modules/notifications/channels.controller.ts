import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { ChannelsService, type Actor } from './channels.service.js';
import { createChannelSchema, emptyBodySchema, setRuleChannelsSchema, updateChannelSchema } from './channels.schemas.js';
import { parseBody } from './http.js';
import { RuleChannelsService } from './rule-channels.service.js';

/** Identity of the actor comes ONLY from the validated session and membership, never from the URL or the body. */
const actor = (req: AuthedRequest): Actor => ({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) });

/**
 * Notification channels API. `channel.read` (engineer+) is METADATA ONLY: no response of any route here contains a webhook URL, signing secret,
 * ciphertext or recipient list (the signing secret appears exactly once, in the create and rotate-secret responses). `channel.manage` is admin+.
 */
@Controller('orgs/:orgId/channels')
export class ChannelsController {
  constructor(@Inject(ChannelsService) private readonly channels: ChannelsService) {}

  @Get() @OrgScoped('channel.read')
  list(@Req() req: AuthedRequest) { return this.channels.list(req.org!.organizationId); }

  @Post() @HttpCode(201) @OrgScoped('channel.manage')
  async create(@Req() req: AuthedRequest) { return this.channels.create(actor(req), await parseBody(req as Request, createChannelSchema)); }

  @Get(':channelId') @OrgScoped('channel.read')
  get(@Req() req: AuthedRequest, @Param('channelId') id: string) { return this.channels.get(req.org!.organizationId, id); }

  @Patch(':channelId') @OrgScoped('channel.manage')
  async update(@Req() req: AuthedRequest, @Param('channelId') id: string) { return this.channels.update(actor(req), id, await parseBody(req as Request, updateChannelSchema)); }

  @Delete(':channelId') @HttpCode(204) @OrgScoped('channel.manage')
  async remove(@Req() req: AuthedRequest, @Param('channelId') id: string): Promise<void> { await this.channels.remove(actor(req), id); }

  @Post(':channelId/test') @HttpCode(202) @OrgScoped('channel.manage')
  async test(@Req() req: AuthedRequest, @Param('channelId') id: string) { await parseBody(req as Request, emptyBodySchema); return this.channels.test(actor(req), id); }

  @Post(':channelId/rotate-secret') @HttpCode(200) @OrgScoped('channel.manage')
  async rotate(@Req() req: AuthedRequest, @Param('channelId') id: string) { await parseBody(req as Request, emptyBodySchema); return this.channels.rotateSecret(actor(req), id); }

  @Get(':channelId/deliveries') @OrgScoped('channel.read')
  deliveries(@Req() req: AuthedRequest, @Param('channelId') id: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.channels.deliveries(req.org!.organizationId, id, { ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}) });
  }
}

/** `GET` is `rule.read` and returns channel ids only; `PUT` is `channel.manage` only (owner decisions Q3 and Q7, FD-12). */
@Controller('orgs/:orgId/rules/:ruleId/channels')
export class RuleChannelsController {
  constructor(@Inject(RuleChannelsService) private readonly links: RuleChannelsService) {}

  @Get() @OrgScoped('rule.read')
  get(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string) { return this.links.get(req.org!.organizationId, ruleId); }

  @Put() @OrgScoped('channel.manage')
  async put(@Req() req: AuthedRequest, @Param('ruleId') ruleId: string) { return this.links.put(actor(req), ruleId, (await parseBody(req as Request, setRuleChannelsSchema)).channel_ids); }
}
