import { and, eq, sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import type { ProcessRequestJob } from '../platform/queue.js';
import type { TelemetryService, StoreResult } from './telemetry.service.js';

export { PoisonError } from './poison.js';
import { PoisonError } from './poison.js';

export type ProcessOutcome = ({ status: 'processed' } & StoreResult) | { status: 'noop' };

/**
 * `process-ingest-request` handler (ADR-004 3.2). One tenant transaction: load the inbox row, no-op if already processed,
 * dispatch the stored events by type to their writers (idempotent inserts, group counters advance from inserted rows only), stamp processed_at, commit.
 * Redelivery after a commit is harmless (processed_at); redelivery after a crash is harmless (the transaction rolled back).
 */
export async function processIngestRequest(db: Db, telemetry: TelemetryService, job: ProcessRequestJob): Promise<ProcessOutcome> {
  if (!job || typeof job.requestId !== 'string' || typeof job.organizationId !== 'string' || typeof job.receivedAt !== 'string') throw new PoisonError('malformed job payload');
  const receivedAt = new Date(job.receivedAt);
  if (Number.isNaN(receivedAt.getTime())) throw new PoisonError('malformed receivedAt');
  try {
    return await withTenant(db, job.organizationId, async (tx) => {
      // FOR UPDATE serialises concurrent deliveries of the same request; the loser then sees processed_at set.
      const rows = await tx.select().from(schema.ingestRequests)
        .where(and(eq(schema.ingestRequests.id, job.requestId), eq(schema.ingestRequests.receivedAt, receivedAt))).for('update');
      const row = rows[0];
      if (!row) throw new PoisonError('request not visible under tenant context (tenant mismatch or missing)');
      if (row.processedAt) return { status: 'noop' } as const;
      const events = (row.payload as { events?: unknown[] } | null)?.events;
      if (!Array.isArray(events)) throw new PoisonError('inbox payload has no events array');
      // Typed dispatch (task 3.2): tenancy comes ONLY from the inbox row (the trusted ingestion context), never from the stored events.
      const result = await telemetry.dispatch(tx, { organizationId: row.organizationId, projectId: row.projectId, environmentId: row.environmentId, requestId: row.id, receivedAt: row.receivedAt }, events);
      await tx.update(schema.ingestRequests).set({ processedAt: sql`now()` })
        .where(and(eq(schema.ingestRequests.id, row.id), eq(schema.ingestRequests.receivedAt, row.receivedAt)));
      return { status: 'processed', ...result } as const;
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23514') throw new Error('missing partition for event time (retryable: maintenance must provision ahead)');
    throw e;
  }
}
