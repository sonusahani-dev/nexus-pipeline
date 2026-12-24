import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { LIMITS, applyClockPolicy, findTenancyFields, normalizeEvent, scrubEvent, uuidv7, type Rejection, type StoredAnyEvent } from '@nexus/shared';
import { CLOCK, DB_APP, INGEST_QUEUE, type Clock } from '../platform/index.js';
import type { IngestQueue } from '../platform/index.js';
import { ProblemException } from '../platform/index.js';
import type { Credential } from '../catalog/index.js';
import { EventWriterRegistry } from '../telemetry/index.js';

export interface RejectedEvent { index: number; code: Rejection['code']; message: string }
export interface AcceptResponse { request_id: string; accepted: number; rejected: RejectedEvent[]; duplicate?: boolean }

const INFRA_PG_CODES = new Set(['57P01', '57P02', '57P03', '53300', '53400', '40001', '40P01', '55P03', '23514']);

function isInfraError(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string; message?: string }; message?: string };
  const code = err.code ?? err.cause?.code;
  return Boolean(code && (code.startsWith('08') || INFRA_PG_CODES.has(code) || /^E(CONNREFUSED|CONNRESET|TIMEDOUT|PIPE)$/.test(code))) || /timeout|terminating connection|Connection terminated/i.test(`${err.message ?? ''} ${err.cause?.message ?? ''}`);
}

@Injectable()
export class IngestService {
  private readonly log = new Logger('IngestService');

  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(INGEST_QUEUE) private readonly queue: IngestQueue, @Inject(CLOCK) private readonly clock: Clock, @Inject(EventWriterRegistry) private readonly writers: EventWriterRegistry) {}

  /** A payload may repeat tenancy fields (SDK-SPEC 2.2) only if they match the credential; a mismatch rejects the WHOLE request. */
  assertScope(events: unknown[], cred: Credential): void {
    for (const ev of events) {
      for (const field of findTenancyFields(ev)) {
        const v = (ev as Record<string, unknown>)[field];
        const expected = field === 'organization_id' ? cred.organizationId : field === 'project_id' ? cred.projectId : field === 'environment_id' ? cred.environmentId : cred.environment;
        if (v !== expected && !(field === 'environment' && v === cred.environmentId)) throw new ProblemException(403, 'credential_scope_mismatch', `payload field ${field} does not match the credential`);
      }
    }
  }

  /**
   * Durable acceptance (ADR-004 3.1): validate and normalize, then ONE tenant transaction that records the idempotency key,
   * writes the validated batch to the inbox and enqueues the processing job. 202 is returned only after COMMIT.
   */
  async accept(cred: Credential, rawEvents: unknown[], rawBody: Buffer, idempotencyKey: string | undefined, opts: { source?: 'sdk' | 'otlp' } = {}): Promise<AcceptResponse> {
    const receivedAt = new Date(this.clock.now());
    const rejected: RejectedEvent[] = [];
    const stored: StoredAnyEvent[] = [];
    const seenIds = new Set<string>();

    const knownServices = await this.serviceNames(cred).catch((e) => { throw this.unavailable(e); });
    const newServices = new Set<string>();

    rawEvents.forEach((raw, index) => {
      const n = normalizeEvent(raw);
      if (!n.ok) { rejected.push({ index, code: n.rejection.code, message: n.rejection.message }); return; }
      // A recognized type is accepted only while its owning module has registered a writer: otherwise the event would be acknowledged and then lost.
      if (!this.writers.has(n.event.eventType)) { rejected.push({ index, code: 'unsupported_event_type', message: `event_type ${n.event.eventType} is recognized but not enabled on this server yet` }); return; }
      const ev = scrubEvent(n.event); // server-side scrubbing (second layer) BEFORE the inbox insert: the stored payload is scrubbed too
      const clock = applyClockPolicy(ev.occurredAt, receivedAt);
      if (!clock.ok) { rejected.push({ index, code: 'timestamp_too_old', message: 'occurred_at is older than 24 hours' }); return; }
      if (!knownServices.has(ev.service) && !newServices.has(ev.service)) {
        if (knownServices.size + newServices.size >= LIMITS.maxServicesPerProject) { rejected.push({ index, code: 'service_cardinality_exceeded', message: `more than ${LIMITS.maxServicesPerProject} services in this project` }); return; }
        newServices.add(ev.service);
      }
      if (seenIds.has(ev.eventId)) return; // duplicate within one request: keep the first
      seenIds.add(ev.eventId);
      stored.push({ ...ev, occurredAt: clock.occurredAt.toISOString(), flags: [...ev.flags, ...clock.flags] } as StoredAnyEvent);
    });

    if (stored.length === 0) return { request_id: uuidv7(), accepted: 0, rejected };

    const key = idempotencyKey ?? `body:${createHash('sha256').update(rawBody).digest('hex')}`;
    const payload = { events: stored };
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload));
    try {
      const r = await withTenant(this.db, cred.organizationId, async (tx) => {
        const requestId = uuidv7();
        const inserted = await tx.execute(sql`INSERT INTO ingest_idempotency (organization_id, project_id, idempotency_key, request_id, request_received_at)
          VALUES (${cred.organizationId}, ${cred.projectId}, ${key}, ${requestId}, ${receivedAt}) ON CONFLICT DO NOTHING RETURNING request_id`);
        if (inserted.rows.length === 0) {
          const prior = await tx.execute(sql`SELECT i.request_id, r.event_count FROM ingest_idempotency i
            LEFT JOIN ingest_requests r ON r.id = i.request_id AND r.received_at = i.request_received_at AND r.organization_id = i.organization_id
            WHERE i.organization_id = ${cred.organizationId} AND i.project_id = ${cred.projectId} AND i.idempotency_key = ${key}`);
          const row = prior.rows[0] as { request_id: string; event_count: number | null };
          return { requestId: row.request_id, accepted: row.event_count ?? 0, duplicate: true };
        }
        await tx.insert(schema.ingestRequests).values({
          id: requestId, organizationId: cred.organizationId, projectId: cred.projectId, environmentId: cred.environmentId, apiKeyId: cred.keyId,
          source: opts.source ?? 'sdk', receivedAt, payload, payloadBytes, eventCount: stored.length,
        });
        await this.queue.enqueueProcessRequest(tx, { requestId, organizationId: cred.organizationId, receivedAt: receivedAt.toISOString() });
        return { requestId, accepted: stored.length, duplicate: false };
      });
      return { request_id: r.requestId, accepted: r.accepted, rejected, ...(r.duplicate ? { duplicate: true } : {}) };
    } catch (e) {
      throw this.unavailable(e);
    }
  }

  private async serviceNames(cred: Credential): Promise<Set<string>> {
    const rows = await withTenant(this.db, cred.organizationId, (tx) => tx.select({ name: schema.services.name }).from(schema.services).where(eq(schema.services.projectId, cred.projectId)));
    return new Set(rows.map((r) => r.name));
  }

  /** Infrastructure failures become 503 + Retry-After (never 202): the SDK retries with the same Idempotency-Key. Anything else is a bug: 500. */
  private unavailable(e: unknown): Error {
    if (e instanceof ProblemException) return e;
    if (isInfraError(e)) {
      this.log.error(`acceptance failed (infrastructure): ${(e as Error).message}`);
      return new ProblemException(503, 'service_unavailable', 'could not durably accept the request; retry with the same Idempotency-Key', { 'retry-after': '5' });
    }
    return e as Error;
  }
}
