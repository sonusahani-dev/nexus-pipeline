import { Module } from '@nestjs/common';
import { CorrelationJobsModule } from './correlation/correlation.module.js';
import { DependencyJobsModule } from './dependencies/dependencies.module.js';
import { ProcessRuleFiringHandler } from './process-rule-firing.handler.js';

/** incidents module (Phase 3 skeleton; ADR-001 section 5): incident lifecycle, engine, correlation, service dependencies. Matrix: platform, tenancy, catalog, errors, rules, deployments. Reaches notifications only through queue jobs. */
@Module({ imports: [DependencyJobsModule, CorrelationJobsModule], providers: [ProcessRuleFiringHandler] })
export class IncidentsModule {}
