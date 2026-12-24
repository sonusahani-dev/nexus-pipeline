import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { EVENT_TYPES, storedEventType, uuidv7, type EventType, type StoredEvent } from '@nexus/shared';
import { JOB_QUEUES, JOB_SENDER, type EventWriter, type JobSender } from '../platform/index.js';
import { ErrorGroupingService, type GroupFlip, type GroupRef, type GroupedEvent, type Occurrence } from '../errors/index.js';
import { EventWriterRegistry } from './event-writer-registry.js';
import { PoisonError } from './poison.js';

export interface StoreContext { organizationId: string; projectId: string; environmentId: string; requestId: string; receivedAt: Date }
export interface StoreResult { received: number; inserted: number; duplicates: number; groups: number; byKind?: Partial<Record<EventType, { received: number; inserted: number; duplicates: number }>> }

const CHUNK = 100;

/**
 * Typed telemetry persistence (error events in Phase 1). Everything runs in the caller's tenant transaction. Inserts are
 * `ON CONFLICT DO NOTHING` on (organization, project, event_id, occurred_at) so redelivery is harmless (ADR-004 3.2/3.5).
 */
/** Writer for exception events (this module and `errors` own them). */
class ExceptionEventWriter implements EventWriter<StoredEvent> {
  readonly kind = 'exception' as const;
  constructor(private readonly service: TelemetryService) {}
  async store(tx: TenantTx, ctx: StoreContext, events: StoredEvent[]) { return this.service.storeErrorEvents(tx, ctx, events); }
}

@Injectable()
export class TelemetryService {
  constructor(
    @Inject(ErrorGroupingService) private readonly grouping: ErrorGroupingService,
    @Optional() @Inject(EventWriterRegistry) readonly writers: EventWriterRegistry = new EventWriterRegistry(),
    /** Fast-path producer (task 3.7). Absent when services are constructed by hand (unit tests): the enqueue is then skipped. */
    @Optional() @Inject(JOB_SENDER) private readonly sender?: JobSender,
  ) {
    if (!this.writers.has('exception')) this.writers.register(new ExceptionEventWriter(this));
  }

  /**
   * Typed dispatch (task 3.2): splits the stored events of one inbox request by type (events persisted before 3.2 carry no type and are
   * exceptions) and hands each group to its writer, in the fixed order of EVENT_TYPES, inside the caller's tenant transaction. A type
   * without a registered writer or a corrupt stored event is a PoisonError (deterministic: retrying cannot help); a writer that throws
   * rolls back the whole request, all types together. Tenancy is taken from `ctx` only.
   */
  async dispatch(tx: TenantTx, ctx: StoreContext, events: unknown[]): Promise<StoreResult> {
    const byType = new Map<EventType, unknown[]>();
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') throw new PoisonError('stored event is not an object');
      let kind: EventType;
      try { kind = storedEventType(ev as { eventType?: unknown }); } catch (e) { throw new PoisonError((e as Error).message); }
      const list = byType.get(kind);
      if (list) list.push(ev); else byType.set(kind, [ev]);
    }
    const total: StoreResult = { received: 0, inserted: 0, duplicates: 0, groups: 0, byKind: {} };
    for (const kind of EVENT_TYPES) {
      const list = byType.get(kind);
      if (!list) continue;
      const writer = this.writers.get(kind);
      if (!writer) throw new PoisonError(`no writer is registered for event type '${kind}'`);
      const o = await writer.store(tx, ctx, list);
      total.received += o.received; total.inserted += o.inserted; total.duplicates += o.duplicates; total.groups += o.groups ?? 0;
      total.byKind![kind] = { received: o.received, inserted: o.inserted, duplicates: o.duplicates };
    }
    return total;
  }

  async storeErrorEvents(tx: TenantTx, ctx: StoreContext, events: StoredEvent[]): Promise<StoreResult> {
    if (events.length === 0) return { received: 0, inserted: 0, duplicates: 0, groups: 0 };
    const serviceIds = await this.ensureServices(tx, ctx, [...new Set(events.map((e) => e.service))]);
    const grouped = this.grouping.classify(events, serviceIds);
    const groupRefs = await this.grouping.ensureGroups(tx, ctx, grouped);
    const groupIds = new Map([...groupRefs].map(([k, v]) => [k, v.id]));

    const byEventId = new Map(grouped.map((g) => [g.event.eventId, g]));
    const rows = grouped.map((g) => ({
      id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, environmentId: ctx.environmentId, serviceId: g.serviceId,
      groupId: groupIds.get(`${g.serviceId}|${g.fingerprint}`)!, eventId: g.event.eventId, ingestRequestId: ctx.requestId,
      occurredAt: new Date(g.event.occurredAt), receivedAt: ctx.receivedAt, release: g.event.release ?? null, severity: g.event.severity,
      type: g.event.type, message: g.event.message, handled: g.event.handled, frames: g.event.frames, traceId: g.event.traceId ?? null,
      spanId: g.event.spanId ?? null, attributes: g.event.attributes, flags: g.event.flags,
    }));

    const insertedEventIds: string[] = [];
    for (let i = 0; i < rows.length; i += CHUNK) {
      const res = await tx.insert(schema.errorEvents).values(rows.slice(i, i + CHUNK))
        .onConflictDoNothing({ target: [schema.errorEvents.organizationId, schema.errorEvents.projectId, schema.errorEvents.eventId, schema.errorEvents.occurredAt] })
        .returning({ eventId: schema.errorEvents.eventId });
      insertedEventIds.push(...res.map((r) => r.eventId));
    }

    // counters advance ONLY from rows that were actually inserted
    const agg = new Map<string, Occurrence>();
    for (const id of insertedEventIds) {
      const g = byEventId.get(id)!;
      const groupId = groupIds.get(`${g.serviceId}|${g.fingerprint}`)!;
      const t = new Date(g.event.occurredAt);
      const cur = agg.get(groupId);
      if (!cur) agg.set(groupId, { groupId, count: 1, firstSeen: t, lastSeen: t, title: g.event.message.slice(0, 500), ...(g.culprit ? { culprit: g.culprit } : {}) });
      else {
        cur.count++;
        if (t < cur.firstSeen) cur.firstSeen = t;
        if (t >= cur.lastSeen) { cur.lastSeen = t; cur.title = g.event.message.slice(0, 500); if (g.culprit) cur.culprit = g.culprit; }
      }
    }
    const flips = await this.grouping.recordOccurrences(tx, [...agg.values()]);
    await this.enqueueFastPath(tx, ctx, grouped, groupRefs, flips);
    return { received: events.length, inserted: insertedEventIds.length, duplicates: events.length - insertedEventIds.length, groups: groupIds.size };
  }

  /**
   * Fast-path producer (plan A2.5). Runs in the caller's tenant transaction, so the job row commits or rolls back with the event rows
   * (a later writer failing rolls back the flip AND the job). Payloads carry ids only; the consumer re-derives scope from the group row.
   * `new_error_group` only for the request that inserted the group; `error_regression` only for the statement that really flipped it.
   */
  private async enqueueFastPath(tx: TenantTx, ctx: StoreContext, grouped: GroupedEvent[], refs: Map<string, GroupRef>, flips: GroupFlip[]): Promise<void> {
    if (!this.sender) return;
    const newest = new Map<string, number>();
    for (const g of grouped) {
      const id = refs.get(`${g.serviceId}|${g.fingerprint}`)!.id;
      newest.set(id, Math.max(newest.get(id) ?? 0, Date.parse(g.event.occurredAt)));
    }
    const jobs: Array<{ kind: 'new_error_group' | 'error_regression'; subjectId: string; occurredAt: string; cycle: string }> = [];
    for (const r of [...refs.values()].filter((x) => x.inserted).sort((a, b) => (a.id < b.id ? -1 : 1))) {
      jobs.push({ kind: 'new_error_group', subjectId: r.id, occurredAt: new Date(newest.get(r.id)!).toISOString(), cycle: 'new' });
    }
    for (const f of flips) jobs.push({ kind: 'error_regression', subjectId: f.groupId, occurredAt: f.regressedAt.toISOString(), cycle: String(f.regressedAt.getTime()) });
    for (const j of jobs) {
      await this.sender.send(tx, JOB_QUEUES.ruleFastPath, { organizationId: ctx.organizationId, kind: j.kind, subjectId: j.subjectId, occurredAt: j.occurredAt },
        { singletonKey: `fp:${ctx.organizationId}:${j.kind}:${j.subjectId}:${j.cycle}` });
    }
  }

  private async ensureServices(tx: TenantTx, ctx: StoreContext, names: string[]): Promise<Map<string, string>> {
    await tx.insert(schema.services).values(names.map((name) => ({ id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, name, technology: 'nodejs' })))
      .onConflictDoNothing({ target: [schema.services.organizationId, schema.services.projectId, schema.services.name] });
    const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services)
      .where(and(eq(schema.services.projectId, ctx.projectId), inArray(schema.services.name, names)));
    return new Map(rows.map((r) => [r.name, r.id]));
  }
}
