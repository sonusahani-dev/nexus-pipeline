import { Global, Module } from '@nestjs/common';
import { SESSION_RESOLVER } from '../platform/index.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { DevMailer, MAILER } from './mailer.js';
import { mailProviders } from './smtp-mailer.js';
import { DbSessionResolver } from './session.resolver.js';
import { ThrottleService } from './throttle.service.js';

/** Authentication (users, sessions, credentials, recovery). Global so the platform AuthGuard can inject SESSION_RESOLVER anywhere. */
@Global()
@Module({
  controllers: [AuthController],
  providers: [DbSessionResolver, { provide: SESSION_RESOLVER, useExisting: DbSessionResolver }, ThrottleService, AuthService, DevMailer, ...mailProviders],
  exports: [SESSION_RESOLVER, DbSessionResolver, MAILER, DevMailer, AuthService],
})
export class IdentityModule {}
