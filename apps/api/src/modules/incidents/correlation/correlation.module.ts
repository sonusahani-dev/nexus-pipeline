import { Module } from '@nestjs/common';
import { CorrelationController } from './controller.js';
import { CorrelationService } from './correlation.service.js';
import { CorrelationJobs } from './jobs.js';

/** Worker-safe half: correlate-error-group, correlation-sweep and link-deployment handlers plus the sweep tick. Imported by IncidentsModule (API and worker). */
@Module({ providers: [CorrelationJobs] })
export class CorrelationJobsModule {}

/** HTTP half (needs DB_APP, sessions and memberships from the platform): loaded by the API process only. */
@Module({ controllers: [CorrelationController], providers: [CorrelationService] })
export class CorrelationApiModule {}
