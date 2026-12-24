// Public surface of the telemetry module (typed event persistence and the ingest-request consumer).
export { TelemetryModule } from './telemetry.module.js';
export { TelemetryService, type StoreContext, type StoreResult } from './telemetry.service.js';
export { EventWriterRegistry } from './event-writer-registry.js';
export { PoisonError, processIngestRequest, type ProcessOutcome } from './process-request.js';
export { runPartitionMaintenance, RETENTION_DAYS, PROVISION_AHEAD_DAYS, type MaintenanceReport } from './partition-maintenance.js';
export { runIdempotencyPurge, resolveIdempotencyRetentionHours, IDEMPOTENCY_RETENTION_FLOOR_HOURS, IDEMPOTENCY_RETENTION_DEFAULT_HOURS, IDEMPOTENCY_RETENTION_MAX_HOURS, type PurgeOptions, type PurgeReport } from './idempotency-retention.js';
