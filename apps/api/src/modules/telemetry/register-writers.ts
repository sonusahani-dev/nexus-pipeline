import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { DeploymentWriter } from '../deployments/index.js';
import { LogRecordWriter } from '../logs/index.js';
import { MetricPointWriter } from '../metrics/index.js';
import { EventWriterRegistry } from './event-writer-registry.js';

/**
 * Registers the owners' typed writers in the EventWriterRegistry at startup (API and worker): a type is accepted at ingestion only while its
 * writer is registered. Adding another type (metrics, deployments) is one constructor parameter and one `register` line.
 */
@Injectable()
export class TelemetryWriterRegistrar implements OnModuleInit {
  constructor(
    @Inject(EventWriterRegistry) private readonly registry: EventWriterRegistry,
    @Inject(LogRecordWriter) private readonly logs: LogRecordWriter,
    @Inject(DeploymentWriter) private readonly deployments: DeploymentWriter,
    @Inject(MetricPointWriter) private readonly metrics: MetricPointWriter,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.logs);
    this.registry.register(this.deployments);
    this.registry.register(this.metrics);
  }
}
