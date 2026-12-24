import { Module } from '@nestjs/common';
import { CorrelationApiModule } from './correlation/correlation.module.js';
import { IncidentsController } from './incidents.controller.js';
import { IncidentsService } from './incidents.service.js';

/** HTTP side of the incidents module (lifecycle API, plan A1.3). Loaded by the API process only: it needs the platform guards and database providers that the worker composition does not have. */
@Module({ imports: [CorrelationApiModule], controllers: [IncidentsController], providers: [IncidentsService] })
export class IncidentsApiModule {}
