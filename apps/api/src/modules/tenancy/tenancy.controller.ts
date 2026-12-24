import { Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { isUuid } from '@nexus/database';
import { INVITABLE_ROLES, ROLES } from '@nexus/shared';
import { Authenticated, OrgScoped, notFound, type AuthedRequest } from '../platform/index.js';
import { readJson, validate } from './http.js';
import { InvitationsService } from './invitations.service.js';
import { MembersService } from './members.service.js';
import { OrganizationsService } from './organizations.service.js';

const name = z.string().trim().min(2).max(100);
const uuidParam = (v: string): string => { if (!isUuid(v)) throw notFound(); return v; };

const CreateOrg = z.strictObject({ name });
const UpdateOrg = z.strictObject({ name });
const RoleChange = z.strictObject({ role: z.enum(ROLES) }); // 'owner' parses, then canManageMember denies it (403): ownership moves only via transfer
const Transfer = z.strictObject({ userId: z.uuid() });
const Invite = z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)), role: z.enum(INVITABLE_ROLES) });
const Accept = z.strictObject({ token: z.string().min(20).max(200) });
const AuditQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().max(300).optional() });

const asAuthed = (req: Request) => req as AuthedRequest;

/** Organizations, switching, members, invitations, audit read. Every /orgs/:orgId/* route is OrgScoped: non-member = 404, missing permission = 403. */
@Controller()
export class TenancyController {
  constructor(
    @Inject(OrganizationsService) private readonly orgs: OrganizationsService,
    @Inject(MembersService) private readonly members: MembersService,
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
  ) {}

  // ---- user-level
  @Get('orgs') @Authenticated()
  listMine(@Req() req: Request) { const a = asAuthed(req).auth!; return this.orgs.listMine(a.userId, a.sessionId); }

  @Post('orgs') @Authenticated()
  async create(@Req() req: Request) { return this.orgs.create(asAuthed(req), (await readJson(req, CreateOrg)).name); }

  @Post('invitations/accept') @Authenticated() @HttpCode(200)
  async accept(@Req() req: Request) { return this.invitations.accept(asAuthed(req), (await readJson(req, Accept)).token); }

  // ---- organization
  @Get('orgs/:orgId') @OrgScoped('org.read')
  get(@Req() req: Request) { return this.orgs.get(asAuthed(req)); }

  @Patch('orgs/:orgId') @OrgScoped('org.settings.update')
  async rename(@Req() req: Request) { return this.orgs.rename(asAuthed(req), (await readJson(req, UpdateOrg)).name); }

  @Delete('orgs/:orgId') @OrgScoped('org.delete') @HttpCode(204)
  async remove(@Req() req: Request) { await this.orgs.remove(asAuthed(req)); }

  @Post('orgs/:orgId/activate') @OrgScoped('org.read') @HttpCode(200)
  activate(@Req() req: Request) { const r = asAuthed(req); return this.orgs.activate(r.auth!.userId, r.auth!.sessionId, r.org!.organizationId); }

  // ---- members
  @Get('orgs/:orgId/members') @OrgScoped('member.read')
  listMembers(@Req() req: Request) { return this.members.list(asAuthed(req)); }

  @Patch('orgs/:orgId/members/:userId') @OrgScoped('member.role.update')
  async changeRole(@Req() req: Request, @Param('userId') userId: string) {
    const body = await readJson(req, RoleChange);
    return this.members.changeRole(asAuthed(req), uuidParam(userId), body.role);
  }

  @Delete('orgs/:orgId/members/:userId') @OrgScoped('member.remove') @HttpCode(204)
  async removeMember(@Req() req: Request, @Param('userId') userId: string) { await this.members.remove(asAuthed(req), uuidParam(userId)); }

  @Post('orgs/:orgId/leave') @OrgScoped('org.read') @HttpCode(204)
  async leave(@Req() req: Request) { await this.members.leave(asAuthed(req)); }

  @Post('orgs/:orgId/ownership-transfer') @OrgScoped('org.ownership.transfer') @HttpCode(200)
  async transfer(@Req() req: Request) { return this.members.transferOwnership(asAuthed(req), (await readJson(req, Transfer)).userId); }

  // ---- invitations
  @Post('orgs/:orgId/invitations') @OrgScoped('member.invite')
  async invite(@Req() req: Request) { const b = await readJson(req, Invite); return this.invitations.create(asAuthed(req), b.email, b.role); }

  @Get('orgs/:orgId/invitations') @OrgScoped('member.invite')
  listInvitations(@Req() req: Request) { return this.invitations.list(asAuthed(req)); }

  @Delete('orgs/:orgId/invitations/:id') @OrgScoped('member.invite') @HttpCode(204)
  async revokeInvitation(@Req() req: Request, @Param('id') id: string) { await this.invitations.revoke(asAuthed(req), uuidParam(id)); }

  // ---- audit
  @Get('orgs/:orgId/audit-logs') @OrgScoped('audit.read')
  audit(@Req() req: Request, @Query() query: Record<string, unknown>) {
    const q = validate(AuditQuery, query);
    const r = asAuthed(req);
    return this.orgs.auditLogs(r.org!.organizationId, r.auth!.userId, q.limit, q.cursor);
  }
}
