import { Global, Module } from '@nestjs/common';
import { JOB_SENDER, JobHandlerRegistry, PgBossJobSender } from './jobs.js';

/** Registry of job handlers and periodic tasks plus the job sender. Global; imported by both the API and the worker composition. */
@Global()
@Module({ providers: [JobHandlerRegistry, PgBossJobSender, { provide: JOB_SENDER, useExisting: PgBossJobSender }], exports: [JobHandlerRegistry, PgBossJobSender, JOB_SENDER] })
export class JobsModule {}
