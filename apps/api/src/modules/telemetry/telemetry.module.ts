import { Module } from '@nestjs/common';
import { DeploymentsModule } from '../deployments/index.js';
import { ErrorsModule } from '../errors/index.js';
import { LogsModule } from '../logs/index.js';
import { MetricsModule } from '../metrics/index.js';
import { EventWriterRegistry } from './event-writer-registry.js';
import { TelemetryWriterRegistrar } from './register-writers.js';
import { TelemetryService } from './telemetry.service.js';

/** Owns the event writer registry (single instance per process; the API process imports this module through ingest, the worker directly). */
@Module({ imports: [ErrorsModule, LogsModule, DeploymentsModule, MetricsModule], providers: [EventWriterRegistry, TelemetryService, TelemetryWriterRegistrar], exports: [EventWriterRegistry, TelemetryService] })
export class TelemetryModule {}
