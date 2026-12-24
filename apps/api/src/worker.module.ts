import { Module } from '@nestjs/common';
import { DeploymentsModule } from './modules/deployments/index.js';
import { ErrorsModule } from './modules/errors/errors.module.js';
import { IncidentsModule } from './modules/incidents/index.js';
import { LogsModule } from './modules/logs/index.js';
import { MetricsModule } from './modules/metrics/index.js';
import { NotificationsModule } from './modules/notifications/index.js';
import { JobsModule } from './modules/platform/jobs.module.js';
import { RulesModule } from './modules/rules/index.js';
import { OrgPurgeModule } from './modules/tenancy/purge/org-purge.module.js';
import { TelemetryModule } from './modules/telemetry/telemetry.module.js';
import { AiModule } from './modules/ai/index.js';
import { WorkerMailModule } from './worker-mail.module.js';
import { WorkerService } from './worker.service.js';

/** Worker entrypoint composition: queue consumers and maintenance only, no controllers. Uses the nexus_worker and nexus_maint roles. */
// Feature modules are imported so their job handlers and periodic tasks register in the JobHandlerRegistry (JobsModule).
@Module({ imports: [JobsModule, WorkerMailModule,ErrorsModule, TelemetryModule, LogsModule, MetricsModule, DeploymentsModule, RulesModule, IncidentsModule, NotificationsModule, OrgPurgeModule, AiModule], providers: [WorkerService] })
export class WorkerModule {}
