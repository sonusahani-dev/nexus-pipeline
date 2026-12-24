import { Module } from '@nestjs/common';
import { ChannelExistenceImpl } from './channel-existence.impl.js';
import { ChannelsController, RuleChannelsController } from './channels.controller.js';
import { ChannelsService } from './channels.service.js';
import { ChannelsOrgDeletion } from './org-deletion.js';
import { NotificationsModule } from './notifications.module.js';
import { RuleChannelsService } from './rule-channels.service.js';

/** HTTP side of notifications (channel management API, rule-channel links, organization-deletion participant `channels`). API process only. */
@Module({
  imports: [NotificationsModule],
  controllers: [ChannelsController, RuleChannelsController],
  providers: [ChannelsService, RuleChannelsService, ChannelsOrgDeletion, ChannelExistenceImpl],
  exports: [ChannelExistenceImpl],
})
export class NotificationsApiModule {}
