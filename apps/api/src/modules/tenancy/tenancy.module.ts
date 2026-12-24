import { Global, Module } from '@nestjs/common';
import { MEMBERSHIP_RESOLVER } from '../platform/index.js';
import { InvitationsService } from './invitations.service.js';
import { MembersService } from './members.service.js';
import { DbMembershipResolver } from './membership.resolver.js';
import { INVITATION_NOTIFIER, MailInvitationNotifier } from './notifier.js';
import { OrganizationsService } from './organizations.service.js';
import { TenancyController } from './tenancy.controller.js';

/** Organizations, membership, invitations, ownership. Global so the platform OrgGuard can inject MEMBERSHIP_RESOLVER anywhere. */
@Global()
@Module({
  controllers: [TenancyController],
  providers: [
    DbMembershipResolver, { provide: MEMBERSHIP_RESOLVER, useExisting: DbMembershipResolver },
    OrganizationsService, MembersService, InvitationsService,
    MailInvitationNotifier, { provide: INVITATION_NOTIFIER, useExisting: MailInvitationNotifier },
  ],
  exports: [MEMBERSHIP_RESOLVER, DbMembershipResolver, INVITATION_NOTIFIER],
})
export class TenancyModule {}
