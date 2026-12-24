import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { uuidv7, type StoredOf } from '@nexus/shared';
import { JOB_QUEUES, JOB_SENDER, PoisonError, type EventWriteContext, type EventWriteOutcome, type EventWriter, type JobSender } from '../platform/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['started', 'succeeded', 'failed', 'rolled_back']);
const CHUNK = 100;
/** Statuses that enqueue `link-deployment` (see enqueueLinks). */
const LINKED_STATUSES = new Set(['failed', 'rolled_back', 'succeeded']);

/**
 * Reserved service name of a deployment that targets the whole project/environment (no service). It is never stored as a service row:
 * the deployment row gets `service_id = NULL`. The CI adapter (POST /ingest/deployments) uses it when `service` is omitted.
 */
export const PROJECT_WIDE_SERVICE = '__project__';

// Column bounds of migration 0011 (the shared wire schema is a little wider: release 200, repository 500, previous_release 200).
const RELEASE_MAX = 128;
const REPOSITORY_MAX = 256;
const PREVIOUS_RELEASE_MAX = 128;
const URL_MAX = 2048;

/** PostgreSQL text cannot hold NUL; acceptance already strips what it can, this is the last line of defense for replayed payloads. */
const stripNul = (s: string): string => (s.includes('\u0000') ? s.replaceAll('\u0000', '') : s);

/**
 * Typed writer for `deployment` events (task 3.12, plan B2.5). Runs only inside the caller's tenant transaction (role nexus_worker). Tenancy comes
 * ONLY from `ctx` (the inbox row); stored events carry no tenancy fields. Inserts are `ON CONFLICT DO NOTHING` on (organization, project, event_id),
 * so a redelivery inserts nothing and therefore enqueues nothing. For every deployment actually inserted with status `failed` a `rule-fast-path`
 * job is enqueued in the SAME transaction (ids only; the consumer re-validates the hints under RLS). `rolled_back` and the other statuses emit
 * nothing (plan B2.5: only `failed`). A throw rolls back the whole request, all event types together.
 */
@Injectable()
export class DeploymentWriter implements EventWriter<StoredOf<'deployment'>> {
  readonly kind = 'deployment' as const;
  private readonly log = new Logger('DeploymentWriter');

  constructor(@Optional() @Inject(JOB_SENDER) private readonly sender?: JobSender) {}

  async store(tx: TenantTx, ctx: EventWriteContext, events: StoredOf<'deployment'>[]): Promise<EventWriteOutcome> {
    if (events.length === 0) return { received: 0, inserted: 0, duplicates: 0 };
    for (const e of events) {
      // A corrupt stored event is deterministic poison (retrying cannot help), never a retried 22P02 / 23502 failure.
      const d = e?.deployment;
      if (!e || typeof e.eventId !== 'string' || !UUID.test(e.eventId) || typeof e.service !== 'string' || e.service.length === 0 || !d || typeof d !== 'object'
        || typeof d.release !== 'string' || !STATUSES.has(d.status) || Number.isNaN(new Date(e.occurredAt).getTime())) {
        throw new PoisonError('stored deployment event is corrupt');
      }
    }
    // Events outside the column bounds are dropped (never truncated: a cut release would match the wrong errors). Counted in `received` only.
    const valid = events.filter((e) => { const r = stripNul(e.deployment.release); return r.length >= 1 && r.length <= RELEASE_MAX; });
    if (valid.length < events.length) this.log.warn(`dropped ${events.length - valid.length} deployment event(s) with an out-of-bounds release (request ${ctx.requestId})`);
    if (valid.length === 0) return { received: events.length, inserted: 0, duplicates: 0 };

    const names = [...new Set(valid.map((e) => e.service).filter((n) => n !== PROJECT_WIDE_SERVICE))];
    const serviceIds = names.length ? await this.ensureServices(tx, ctx, names) : new Map<string, string>();
    const rows = valid.map((e) => {
      const d = e.deployment;
      const repository = d.repository ? stripNul(d.repository).slice(0, REPOSITORY_MAX) : null;
      const previous = d.previousRelease ? stripNul(d.previousRelease) : null;
      const url = d.url ? stripNul(d.url) : null;
      return {
        id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, environmentId: ctx.environmentId,
        serviceId: e.service === PROJECT_WIDE_SERVICE ? null : serviceIds.get(e.service)!, eventId: e.eventId,
        release: stripNul(d.release), status: d.status, commitSha: d.commitSha ?? null,
        repository: repository && repository.length > 0 ? repository : null,
        previousRelease: previous && previous.length <= PREVIOUS_RELEASE_MAX ? previous : null,
        url: url && url.length <= URL_MAX && /^https?:\/\//i.test(url) ? url : null,
        occurredAt: new Date(e.occurredAt), receivedAt: ctx.receivedAt, ingestRequestId: ctx.requestId, flags: e.flags ?? [], attributes: e.attributes ?? {},
      };
    });
    const inserted: Array<{ id: string; serviceId: string | null; status: string; occurredAt: Date; release: string }> = [];
    for (let i = 0; i < rows.length; i += CHUNK) {
      const res = await tx.insert(schema.deployments).values(rows.slice(i, i + CHUNK))
        .onConflictDoNothing({ target: [schema.deployments.organizationId, schema.deployments.projectId, schema.deployments.eventId] })
        .returning({ id: schema.deployments.id, serviceId: schema.deployments.serviceId, status: schema.deployments.status, occurredAt: schema.deployments.occurredAt, release: schema.deployments.release });
      inserted.push(...res);
    }
    await this.enqueueFailed(tx, ctx, inserted.filter((r) => r.status === 'failed'));
    await this.enqueueLinks(tx, ctx, inserted.filter((r) => LINKED_STATUSES.has(r.status)));
    return { received: events.length, inserted: inserted.length, duplicates: valid.length - inserted.length };
  }

  /** Canonical `deployment_failed` payload of the rule fast path (ids only). Same transaction as the rows: they commit or roll back together. */
  private async enqueueFailed(tx: TenantTx, ctx: EventWriteContext, failed: Array<{ id: string; serviceId: string | null; occurredAt: Date }>): Promise<void> {
    if (!this.sender) return;
    for (const f of [...failed].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      await this.sender.send(tx, JOB_QUEUES.ruleFastPath, {
        organizationId: ctx.organizationId, kind: 'deployment_failed', subjectId: f.id, occurredAt: f.occurredAt.toISOString(),
        projectId: ctx.projectId, environmentId: ctx.environmentId, ...(f.serviceId ? { serviceId: f.serviceId } : {}),
      }, { singletonKey: `fp:${ctx.organizationId}:deployment_failed:${f.id}:new` });
    }
  }

  /**
   * `link-deployment` jobs (plan A3.4): one per NEWLY inserted finished deployment (failed, rolled_back, succeeded; `started` is not a finished deployment and
   * its completion arrives as its own event), same transaction as the row. The consumer (incidents) never reads this table: the payload carries every fact.
   */
  private async enqueueLinks(tx: TenantTx, ctx: EventWriteContext, rows: Array<{ id: string; serviceId: string | null; status: string; occurredAt: Date; release: string }>): Promise<void> {
    if (!this.sender) return;
    for (const d of [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      await this.sender.send(tx, JOB_QUEUES.linkDeployment, {
        organizationId: ctx.organizationId, deploymentId: d.id, projectId: ctx.projectId, environmentId: ctx.environmentId, serviceId: d.serviceId,
        occurredAt: d.occurredAt.toISOString(), status: d.status, release: d.release,
      }, { singletonKey: `ld:${ctx.organizationId}:${d.id}` });
    }
  }

  /** Same pattern as the exception and log writers: services are created by the worker role under the tenant context, idempotently. */
  private async ensureServices(tx: TenantTx, ctx: EventWriteContext, names: string[]): Promise<Map<string, string>> {
    await tx.insert(schema.services).values(names.map((name) => ({ id: uuidv7(), organizationId: ctx.organizationId, projectId: ctx.projectId, name, technology: 'nodejs' })))
      .onConflictDoNothing({ target: [schema.services.organizationId, schema.services.projectId, schema.services.name] });
    const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services)
      .where(and(eq(schema.services.projectId, ctx.projectId), inArray(schema.services.name, names)));
    return new Map(rows.map((r) => [r.name, r.id]));
  }
}
