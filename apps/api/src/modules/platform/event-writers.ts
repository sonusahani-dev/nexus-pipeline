import type { TenantTx } from '@nexus/database';
import type { EventType } from '@nexus/shared';

/**
 * Typed event persistence PORT (task 3.2). Each event type has exactly one owning module that implements an EventWriter
 * (exceptions: telemetry/errors today; logs: `logs` (task 3.14); metrics: `metrics` (3.15); deployments: `deployments` (3.12)).
 * The `telemetry` module registers the writers in its EventWriterRegistry and dispatches inbox events to them by type; ingestion
 * accepts an event type only while a writer for it is registered (so a recognized but not yet implemented type is rejected with
 * `unsupported_event_type` instead of being accepted and then lost). The interface lives in platform so that logs, metrics and
 * deployments can implement it without importing telemetry (module matrix: telemetry imports them, never the reverse).
 */
export interface EventWriteContext {
  organizationId: string;
  projectId: string;
  environmentId: string;
  /** The inbox request being processed. */
  requestId: string;
  receivedAt: Date;
}

export interface EventWriteOutcome {
  received: number;
  inserted: number;
  duplicates: number;
  /** Error groups touched (exceptions only). */
  groups?: number;
}

/**
 * Contract for implementations: run only inside the caller's tenant transaction (`tx`), never open your own; be idempotent (insert
 * `ON CONFLICT DO NOTHING` on the event's natural key) because redelivery after a crash and replay re-run the writer; derive tenancy
 * ONLY from `ctx` (events carry no tenancy fields); a thrown error rolls back the whole request (all event types together).
 */
export interface EventWriter<E = unknown> {
  readonly kind: EventType;
  store(tx: TenantTx, ctx: EventWriteContext, events: E[]): Promise<EventWriteOutcome>;
}
