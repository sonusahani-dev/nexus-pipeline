import { Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { uuidv7, type StoredOf } from '@nexus/shared';
import { PoisonError, type EventWriteContext, type EventWriteOutcome, type EventWriter } from '../platform/index.js';

const CHUNK = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEVERITIES = new Set(['debug', 'info', 'warn', 'error', 'fatal']);

/**
 * Typed writer for `log` events (task 3.14, FD-3). Runs only inside the caller's tenant transaction. Tenancy comes ONLY from `ctx`
 * (the inbox row); stored events carry no tenancy fields. Inserts are `ON CONFLICT DO NOTHING` on (organization, project, event_id,
 * occurred_at) so redelivery inserts nothing, and the whole request rolls back if anything throws (atomic with the other event types).
 */
@Injectable()
export class LogRecordWriter implements EventWriter<StoredOf<'log'>> {
  readonly kind = 'log' as const;

  async store(tx: TenantTx, ctx: EventWriteContext, events: StoredOf<'log'>[]): Promise<EventWriteOutcome> {
    if (events.length === 0) return { received: 0, inserted: 0, duplicates: 0 };
    for (const e of events) {
      // A corrupt stored event is deterministic poison (retrying cannot help), never a retried 22P02 / 23514 / 23502 failure.
      if (!e || typeof e.eventId !== 'string' || !UUID.test(e.eventId) || typeof e.service !== 'string' || e.service.length === 0
        || typeof e.message !== 'string' || !SEVERITIES.has(e.severity) || Number.isNaN(new Date(e.occurredAt).getTime())) {
        throw new PoisonError('stored log event is corrupt');
      }
    }
    const serviceIds = await this.ensureServices(tx, ctx, [...new Set(events.map((e) => e.service))]);
    const rows = events.map((e) => ({
      id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, environmentId: ctx.environmentId,
      serviceId: serviceIds.get(e.service)!, ingestRequestId: ctx.requestId, eventId: e.eventId,
      occurredAt: new Date(e.occurredAt), receivedAt: ctx.receivedAt, severity: e.severity, message: stripNul(e.message),
      body: e.body ?? null, logger: e.logger ?? null, traceId: e.traceId ?? null, spanId: e.spanId ?? null, release: e.release ?? null,
      attributes: e.attributes ?? {}, flags: e.flags ?? [],
    }));
    let inserted = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const res = await tx.insert(schema.logRecords).values(rows.slice(i, i + CHUNK))
        .onConflictDoNothing({ target: [schema.logRecords.organizationId, schema.logRecords.projectId, schema.logRecords.eventId, schema.logRecords.occurredAt] })
        .returning({ id: schema.logRecords.id });
      inserted += res.length;
    }
    return { received: events.length, inserted, duplicates: events.length - inserted };
  }

  /** Same pattern as telemetry's error path: services are created by the worker role under the tenant context, idempotently. */
  private async ensureServices(tx: TenantTx, ctx: EventWriteContext, names: string[]): Promise<Map<string, string>> {
    await tx.insert(schema.services).values(names.map((name) => ({ id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, name, technology: 'nodejs' })))
      .onConflictDoNothing({ target: [schema.services.organizationId, schema.services.projectId, schema.services.name] });
    const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services)
      .where(and(eq(schema.services.projectId, ctx.projectId), inArray(schema.services.name, names)));
    return new Map(rows.map((r) => [r.name, r.id]));
  }
}

/** PostgreSQL text cannot hold NUL; acceptance already strips control characters, this is the last line of defense for replayed payloads. */
const stripNul = (s: string): string => (s.includes('\u0000') ? s.replaceAll('\u0000', '') : s);
