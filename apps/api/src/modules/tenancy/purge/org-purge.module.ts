import { Module } from '@nestjs/common';
import { ORG_PURGE_CONFIG, resolveOrgPurgeConfig } from './config.js';
import { OrgPurgeSweeper, PurgeOrganizationHandler } from './jobs.js';

/** Worker-safe half of the organization purge (task 3.17): the job handler and the periodic finder. Imported by the worker composition only. */
@Module({
  providers: [{ provide: ORG_PURGE_CONFIG, useFactory: () => resolveOrgPurgeConfig() }, PurgeOrganizationHandler, OrgPurgeSweeper],
  exports: [ORG_PURGE_CONFIG],
})
export class OrgPurgeModule {}
