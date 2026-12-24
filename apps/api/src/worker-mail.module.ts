import { Global, Module } from '@nestjs/common';
import { DevMailer, MAILER, mailProviders } from './modules/identity/index.js';
import { CONFIG, loadConfig, type AppConfig } from './modules/platform/index.js';

/**
 * Worker-side mail transport (task 3.13): the worker composition has no IdentityModule, but email notification deliveries run in the worker. Same transport selection and fail-closed production config as the API.
 * The worker composition also has no PlatformModule (the worker builds its own pools), so the validated AppConfig that DevMailer and the mail providers inject is provided here (task 3.18 fix:
 * without it `node dist/worker.js` died at boot with "Nest can't resolve dependencies of the DevMailer (?)").
 */
@Global()
@Module({ providers: [{ provide: CONFIG, useFactory: (): AppConfig => loadConfig() }, DevMailer, ...mailProviders], exports: [MAILER] })
export class WorkerMailModule {}
