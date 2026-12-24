import { Module } from '@nestjs/common';
import { DependencyJobs } from './jobs.js';
import { DependenciesController } from './dependencies.controller.js';
import { DependenciesService } from './dependencies.service.js';

/** Worker-safe half: job handlers and periodic tasks (need only the global JobHandlerRegistry). Imported by IncidentsModule (API and worker). */
@Module({ providers: [DependencyJobs] })
export class DependencyJobsModule {}

/** HTTP half (needs DB_APP, sessions and memberships from the platform): loaded by the API process only (AppModule). */
@Module({ controllers: [DependenciesController], providers: [DependenciesService] })
export class DependenciesApiModule {}
