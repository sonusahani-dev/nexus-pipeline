import { Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { uuidv7, type StoredOf } from '@nexus/shared';
import { PoisonError, type EventWriteContext, type EventWriteOutcome, type EventWriter } from '../platform/index.js';
import { attributeHash, boundSeriesAttributes, SERIES_CAP_PER_PROJECT, stripNul } from './series-key.js';

const CHUNK = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = new Set(['gauge', 'sum_delta']);
const LAST_SEEN_GRANULARITY_MS = 60_000;
const WARN_EVERY_MS = 60_000;

/** The writer outcome plus the metrics-specific count of points dropped because the project is at its series cap. */
export interface MetricsWriteOutcome extends EventWriteOutcome { droppedSeriesCap: number }

interface Spec { key: string; serviceId: string; name: string; kind: 'gauge' | 'sum_delta'; unit: string | null; attributes: Record<string, string>; hash: string }

/**
 * Typed writer for `metric` events (task 3.15). Runs only inside the caller's tenant transaction; tenancy comes ONLY from `ctx`.
 * Series identity = (service, name, kind + canonical bounded attribute hash). New series are created under a per-project advisory lock so the
 * cap of 500 per project cannot be overshot by concurrent workers (the database trigger is the backstop); points of a series that would exceed
 * the cap are DROPPED (counted in `droppedSeriesCap`, rate-limited warning) while existing series keep writing. Acceptance cannot know the cap
 * (it happens before the writer and has no per-project series count), so `series_cardinality_exceeded` is a write-time outcome, not a per-event
 * rejection. Points are inserted in chunks `ON CONFLICT DO NOTHING` on the primary key, so redelivery is a no-op; sum_delta values are stored as deltas.
 */
@Injectable()
export class MetricPointWriter implements EventWriter<StoredOf<'metric'>> {
  readonly kind = 'metric' as const;
  private readonly log = new Logger('MetricPointWriter');
  private readonly lastWarn = new Map<string, number>();

  async store(tx: TenantTx, ctx: EventWriteContext, events: StoredOf<'metric'>[]): Promise<MetricsWriteOutcome> {
    if (events.length === 0) return { received: 0, inserted: 0, duplicates: 0, droppedSeriesCap: 0 };
    for (const e of events) {
      // A corrupt stored event is deterministic poison (retrying cannot help), never a retried 22P02 / 23514 / 23502 failure.
      if (!e || typeof e.eventId !== 'string' || !UUID.test(e.eventId) || typeof e.service !== 'string' || e.service.length === 0
        || typeof e.name !== 'string' || stripNul(e.name).length < 1 || e.name.length > 200 || !KINDS.has(e.kind)
        || typeof e.value !== 'number' || !Number.isFinite(e.value) || Number.isNaN(new Date(e.occurredAt).getTime())
        || (e.unit !== undefined && typeof e.unit !== 'string')) {
        throw new PoisonError('stored metric event is corrupt');
      }
    }
    const serviceIds = await this.ensureServices(tx, ctx, [...new Set(events.map((e) => e.service))]);
    const prepared = events.map((e) => {
      const attributes = boundSeriesAttributes(e.attributes);
      const name = stripNul(e.name);
      const serviceId = serviceIds.get(e.service)!;
      const hash = attributeHash(e.kind, attributes);
      const spec: Spec = { key: `${serviceId}|${name}|${hash}`, serviceId, name, kind: e.kind, unit: e.unit ? stripNul(e.unit).slice(0, 50) : null, attributes, hash };
      return { e, spec };
    });
    const specs = new Map<string, Spec>();
    for (const p of prepared) if (!specs.has(p.spec.key)) specs.set(p.spec.key, p.spec);

    const names = [...new Set([...specs.values()].map((s) => s.name))];
    const svcIds = [...new Set([...specs.values()].map((s) => s.serviceId))];
    let ids = await this.lookup(tx, ctx, names, svcIds);
    const missing = [...specs.values()].filter((s) => !ids.has(s.key));
    const droppedKeys = new Set<string>();
    if (missing.length > 0) {
      // serialize creation per project (the trigger takes the same lock; advisory transaction locks are re-entrant), then re-check what exists
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`metric_series:${ctx.projectId}`}, 0))`);
      ids = await this.lookup(tx, ctx, names, svcIds);
      const still = missing.filter((s) => !ids.has(s.key));
      if (still.length > 0) {
        const [{ n }] = (await tx.select({ n: sql<number>`count(*)::int` }).from(schema.metricSeries)
          .where(and(eq(schema.metricSeries.organizationId, ctx.organizationId), eq(schema.metricSeries.projectId, ctx.projectId)))) as [{ n: number }];
        const room = Math.max(0, SERIES_CAP_PER_PROJECT - n);
        const create = still.slice(0, room);
        for (const s of still.slice(room)) droppedKeys.add(s.key);
        for (let i = 0; i < create.length; i += CHUNK) {
          await tx.insert(schema.metricSeries).values(create.slice(i, i + CHUNK).map((s) => ({
            id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, environmentId: ctx.environmentId, serviceId: s.serviceId,
            name: s.name, kind: s.kind, unit: s.unit, attributeHash: s.hash, attributes: s.attributes,
          }))).onConflictDoNothing();
        }
        if (create.length > 0) ids = await this.lookup(tx, ctx, names, svcIds);
      }
    }

    let dropped = 0;
    const rows: (typeof schema.metricPoints.$inferInsert)[] = [];
    for (const { e, spec } of prepared) {
      const seriesId = ids.get(spec.key);
      if (!seriesId || droppedKeys.has(spec.key)) { dropped++; continue; }
      rows.push({ organizationId: ctx.organizationId, projectId: ctx.projectId, seriesId, occurredAt: new Date(e.occurredAt), eventId: e.eventId, receivedAt: ctx.receivedAt, ingestRequestId: ctx.requestId, value: e.value });
    }
    let inserted = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const res = await tx.insert(schema.metricPoints).values(rows.slice(i, i + CHUNK))
        .onConflictDoNothing({ target: [schema.metricPoints.organizationId, schema.metricPoints.seriesId, schema.metricPoints.occurredAt, schema.metricPoints.eventId] })
        .returning({ eventId: schema.metricPoints.eventId });
      inserted += res.length;
    }
    const touched = [...new Set(rows.map((r) => r.seriesId))];
    if (touched.length > 0) {
      await tx.update(schema.metricSeries).set({ lastSeenAt: ctx.receivedAt })
        .where(and(eq(schema.metricSeries.organizationId, ctx.organizationId), inArray(schema.metricSeries.id, touched),
          lt(schema.metricSeries.lastSeenAt, new Date(ctx.receivedAt.getTime() - LAST_SEEN_GRANULARITY_MS))));
    }
    if (dropped > 0) this.warnDropped(ctx.projectId, dropped);
    return { received: events.length, inserted, duplicates: rows.length - inserted, droppedSeriesCap: dropped };
  }

  private async lookup(tx: TenantTx, ctx: EventWriteContext, names: string[], serviceIds: string[]): Promise<Map<string, string>> {
    const found = await tx.select({ id: schema.metricSeries.id, serviceId: schema.metricSeries.serviceId, name: schema.metricSeries.name, hash: schema.metricSeries.attributeHash })
      .from(schema.metricSeries)
      .where(and(eq(schema.metricSeries.organizationId, ctx.organizationId), eq(schema.metricSeries.projectId, ctx.projectId), eq(schema.metricSeries.environmentId, ctx.environmentId),
        inArray(schema.metricSeries.name, names), inArray(schema.metricSeries.serviceId, serviceIds)));
    return new Map(found.map((r) => [`${r.serviceId}|${r.name}|${r.hash}`, r.id]));
  }

  /** Same pattern as the other writers: services are created by the worker role under the tenant context, idempotently. */
  private async ensureServices(tx: TenantTx, ctx: EventWriteContext, names: string[]): Promise<Map<string, string>> {
    await tx.insert(schema.services).values(names.map((name) => ({ id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, name, technology: 'nodejs' })))
      .onConflictDoNothing({ target: [schema.services.organizationId, schema.services.projectId, schema.services.name] });
    const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services)
      .where(and(eq(schema.services.organizationId, ctx.organizationId), eq(schema.services.projectId, ctx.projectId), inArray(schema.services.name, names)));
    return new Map(rows.map((r) => [r.name, r.id]));
  }

  /** At most one warning per project per minute; no event content is logged. */
  private warnDropped(projectId: string, dropped: number): void {
    const now = Date.now();
    if (now - (this.lastWarn.get(projectId) ?? 0) < WARN_EVERY_MS) return;
    this.lastWarn.set(projectId, now);
    if (this.lastWarn.size > 10_000) this.lastWarn.clear();
    this.log.warn(`series_cardinality_exceeded: dropped ${dropped} metric point(s) of new series beyond the cap of ${SERIES_CAP_PER_PROJECT} per project (project ${projectId})`);
  }
}
