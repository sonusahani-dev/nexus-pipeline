import { Global, Module } from '@nestjs/common';
import { NotificationsApiModule, ChannelExistenceImpl } from './modules/notifications/index.js';
import { CHANNEL_EXISTENCE } from './modules/rules/index.js';

/**
 * Composition glue (not a feature module): the rules module declares the CHANNEL_EXISTENCE port, the notifications module implements it, and the
 * module matrix lets neither import the other (rules must not import notifications; notifications may not import rules). The application root may
 * see both, so the binding lives here. Global so RulesService (in RulesApiModule) resolves it; without this module a non-empty
 * `actions.notify.channel_ids` is rejected 422 `unknown_channel`.
 */
@Global()
@Module({
  imports: [NotificationsApiModule],
  providers: [{ provide: CHANNEL_EXISTENCE, useExisting: ChannelExistenceImpl }],
  exports: [CHANNEL_EXISTENCE],
})
export class NotificationsApiBindingModule {}
