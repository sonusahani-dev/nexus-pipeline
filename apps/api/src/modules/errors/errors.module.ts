import { Module } from '@nestjs/common';
import { ErrorGroupingService } from './error-grouping.service.js';
import { ErrorsController } from './errors.controller.js';
import { ErrorsReadService } from './errors-read.service.js';
import { ErrorStatusController } from './errors-status.controller.js';
import { ErrorStatusService } from './errors-status.service.js';

/** Grouping logic only: needs no platform providers, so the worker process can load it without the HTTP stack. */
@Module({ providers: [ErrorGroupingService], exports: [ErrorGroupingService] })
export class ErrorsModule {}

/** HTTP read side (Errors Dashboard API). Loaded by the API process only. */
@Module({ controllers: [ErrorsController, ErrorStatusController], providers: [ErrorsReadService, ErrorStatusService] })
export class ErrorsReadModule {}
