import { Module } from '@nestjs/common';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { DeploymentsApiModule, DeploymentsModule } from './modules/deployments/index.js';
import { ErrorsReadModule } from './modules/errors/index.js';
import { IdentityModule } from './modules/identity/index.js';
import { DependenciesApiModule, IncidentsApiModule, IncidentsModule } from './modules/incidents/index.js';
import { IngestModule } from './modules/ingest/ingest.module.js';
import { LogsModule, LogsReadModule } from './modules/logs/index.js';
import { MetricsModule, MetricsReadModule } from './modules/metrics/index.js';
import { NotificationsModule } from './modules/notifications/index.js';
import { NotificationsApiBindingModule } from './notifications-api.module.js';
import { JobsModule } from './modules/platform/jobs.module.js';
import { PlatformModule } from './modules/platform/platform.module.js';
import { RulesApiModule, RulesModule } from './modules/rules/index.js';
import { TenancyModule } from './modules/tenancy/index.js';
import { AiApiModule } from './modules/ai/index.js';
import { IntegrationsModule } from './modules/integrations/index.js';

/** HTTP entrypoint composition. The worker entrypoint (worker.ts) composes its own module set. */
// LogsModule, MetricsModule and DeploymentsModule are empty skeletons (task 3.1): they carry no providers, routes or tables yet.
@Module({ imports: [JobsModule, PlatformModule, IdentityModule, TenancyModule, CatalogModule, IngestModule, ErrorsReadModule, LogsModule, LogsReadModule, MetricsModule, MetricsReadModule, DeploymentsModule, DeploymentsApiModule, RulesModule, RulesApiModule, IncidentsModule, IncidentsApiModule, DependenciesApiModule, NotificationsModule, NotificationsApiBindingModule, AiApiModule, IntegrationsModule] })
export class AppModule {}
