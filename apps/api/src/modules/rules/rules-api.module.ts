import { Module } from '@nestjs/common';
import { RulesOrgDeletion } from './org-deletion.js';
import { RulesController } from './rules.controller.js';
import { RulesService } from './rules.service.js';

/**
 * HTTP side of the rules module (rules management API, plan A2.3). Loaded by the API process only: it needs the platform guards and the
 * database providers the worker composition does not have (same split as errors and incidents). The CHANNEL_EXISTENCE port (task 3.13)
 * is bound by the notifications module; it is optional here.
 */
@Module({ controllers: [RulesController], providers: [RulesService, RulesOrgDeletion], exports: [RulesService] })
export class RulesApiModule {}
