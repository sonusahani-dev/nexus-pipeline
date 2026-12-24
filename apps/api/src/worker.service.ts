import { Inject, Injectable, Logger, Optional, type OnApplicationShutdown } from '@nestjs/common';
import { PgBoss, type Job } from 'pg-boss';
import type pg from 'pg';
import { createPool, makeDb, requireEnv, type Db } from '@nexus/database';
import { INGEST_WORK_OPTIONS, QUEUES, WORKER_BOSS_OPTIONS, type ProcessRequestJob } from './modules/platform/queue.js';
import { JobHandlerRegistry, PgBossJobSender, type JobContext, type JobHandler } from './modules/platform/jobs.js';
import { PoisonError as PlatformPoisonError } from './modules/platform/poison.js';
import { DeletedOrgGate, jobOrganizationId } from './modules/platform/org-gate.js';
import { JOB_QUEUES } from './modules/platform/job-queues.js';
import { PoisonError, processIngestRequest } from './modules/telemetry/process-request.js';
import { runPartitionMaintenance } from './modules/telemetry/partition-maintenance.js';
import { resolveIdempotencyRetentionHours, runIdempotencyPurge } from './modules/telemetry/idempotency-retention.js';
import { purgeExpiredIdentityData } from './modules/identity/purge.js';
import { TelemetryService } from './modules/telemetry/telemetry.service.js';

const MAINTENANCE_EVERY_MS = 10 * 60_000;
const IDEMPOTENCY_PURGE_EVERY_MS = 15 * 60_000;

export interface WorkerHandle { stop(): Promise<void> }

/**
 * Worker runtime: pg-boss consumer for process-ingest-request plus the partition maintenance loop. The consumer is idempotent
 * (processed_at + ON CONFLICT DO NOTHING), so at-least-once delivery, crash recovery and retries never duplicate data.
 */
@Injectable()
export class WorkerService implements OnApplicationShutdown {
  private readonly log = new Logger('Worker');
  private boss?: PgBoss;
  private pools: pg.Pool[] = [];
  private timer?: NodeJS.Timeout;
  private purgeTimer?: NodeJS.Timeout;
  private purgeRun?: Promise<void>;

  private gates?: WeakMap<Db, DeletedOrgGate>;
  private readonly periodicTimers: NodeJS.Timeout[] = [];
  private periodicRuns: Promise<void>[] = [];

  constructor(
    @Inject(TelemetryService) private readonly telemetry: TelemetryService,
    @Optional() @Inject(JobHandlerRegistry) private readonly registry: JobHandlerRegistry = new JobHandlerRegistry(),
    @Optional() @Inject(PgBossJobSender) private readonly sender: PgBossJobSender = new PgBossJobSender(),
  ) {}

  async start(urls: { worker?: string; maint?: string } = {}): Promise<void> {
    const workerUrl = urls.worker ?? requireEnv('DATABASE_URL_WORKER');
    const maintUrl = urls.maint ?? requireEnv('DATABASE_URL_MAINT');
    const workerPool = createPool(workerUrl, { max: 10, applicationName: 'nexus-worker' });
    const maintPool = createPool(maintUrl, { max: 2, applicationName: 'nexus-maint' });
    this.pools.push(workerPool, maintPool);
    const db = makeDb(workerPool);

    const boss = new PgBoss({ connectionString: workerUrl, max: 6, application_name: 'nexus-worker-queue', ...WORKER_BOSS_OPTIONS });
    boss.on('error', (e: Error) => this.log.error(`pg-boss: ${e.message}`));
    await boss.start();
    this.boss = boss;

    // perJobResults: a poison job goes to the DLQ on its first failure; everything else retries with the queue's backoff.
    await boss.work<ProcessRequestJob>(QUEUES.processIngestRequest, { ...INGEST_WORK_OPTIONS, perJobResults: true }, (jobs) => this.handle(db, jobs));

    // Phase 3: generic handlers registered by feature modules (rules, incidents, notifications, deployments, ...) and periodic tasks.
    this.sender.setBoss(boss);
    const ctx: JobContext = { db, log: this.log, sender: this.sender };
    for (const h of this.registry.handlers()) {
      await boss.work<object>(h.queue.name, { ...h.queue.work, perJobResults: true }, (jobs) => this.runHandler(h, ctx, jobs));
    }
    for (const t of this.registry.periodic()) {
      let running = false;
      const run = () => {
        if (running) return; // never overlap within a process
        running = true;
        const p = t.run(ctx).catch((e: Error) => this.log.error(`periodic task ${t.name} failed: ${e.message}`)).finally(() => { running = false; });
        this.periodicRuns.push(p);
        void p.finally(() => { this.periodicRuns = this.periodicRuns.filter((x) => x !== p); });
      };
      const timer = setInterval(run, t.everyMs);
      timer.unref();
      this.periodicTimers.push(timer);
    }

    const tick = () => runPartitionMaintenance(maintPool)
      .then((r) => { if (r.problems.length) this.log.warn(`partition maintenance problems: ${JSON.stringify(r.problems)}`); else if (r.provisioned.length || r.retired.length) this.log.log(`partitions: +${r.provisioned.length} -${r.retired.length}`); })
      .catch((e: Error) => this.log.error(`partition maintenance failed: ${e.message}`));
    await tick(); // provision before the first job is processed
    this.timer = setInterval(() => void tick(), MAINTENANCE_EVERY_MS);
    this.timer.unref();

    // Idempotency-key retention (docs/IDEMPOTENCY-RETENTION.md). Invalid configuration (below the 72 h floor) fails startup, never clamps.
    const retentionHours = resolveIdempotencyRetentionHours();
    let purging = false;
    const purgeTick = async () => {
      if (purging) return; // never overlap within a process; other workers are safe through SKIP LOCKED
      purging = true;
      try {
        const r = await runIdempotencyPurge(workerPool, { retentionHours });
        if (r.deleted || r.capped) this.log.log(`idempotency purge: deleted=${r.deleted} batches=${r.batches}${r.capped ? ' (capped, continues next run)' : ''} cutoff=${r.cutoff.toISOString()}`);
      } catch (e) { this.log.error(`idempotency purge failed: ${(e as Error).message}`); }
      try {
        const i = await purgeExpiredIdentityData(makeDb(workerPool));
        if (i.sessions || i.authTokens || i.throttle) this.log.log(`identity purge: sessions=${i.sessions} authTokens=${i.authTokens} throttle=${i.throttle}`);
      } catch (e) { this.log.error(`identity purge failed: ${(e as Error).message}`); } finally { purging = false; }
    };
    const run = () => { this.purgeRun = purgeTick(); };
    run();
    this.purgeTimer = setInterval(run, IDEMPOTENCY_PURGE_EVERY_MS);
    this.purgeTimer.unref();
  }

  async handle(db: Db, jobs: Job<ProcessRequestJob>[]): Promise<Array<{ id: string; status: 'completed' | 'failed' | 'deadletter' }>> {
    const out: Array<{ id: string; status: 'completed' | 'failed' | 'deadletter' }> = [];
    for (const job of jobs) {
      try {
        if (await this.drained(db, job.data)) { // R-3.0b-2: drain, never process data of an organization awaiting purge
          this.log.warn(`drained ingest job ${job.id}: organization is deleted`);
          out.push({ id: job.id, status: 'completed' });
          continue;
        }
        await processIngestRequest(db, this.telemetry, job.data);
        out.push({ id: job.id, status: 'completed' });
      } catch (e) {
        const poison = e instanceof PoisonError;
        this.log.error(`${poison ? 'poison' : 'retryable'} failure for job ${job.id}: ${(e as Error).message}`);
        out.push({ id: job.id, status: poison ? 'deadletter' : 'failed' });
      }
    }
    return out;
  }

  /** True when the job's organization is soft-deleted (R-3.0b-2/-4). Fails OPEN: a gate failure is logged and the handler's own tenant validation stays the authority. */
  private async drained(db: Db, data: unknown): Promise<boolean> {
    try {
      const gates = (this.gates ??= new WeakMap());
      let g = gates.get(db);
      if (!g) { g = new DeletedOrgGate(db); gates.set(db, g); }
      return await g.isSoftDeleted(jobOrganizationId(data));
    } catch (e) {
      this.log.warn(`deleted-organization gate failed (job not drained): ${(e as Error).message}`);
      return false;
    }
  }

  /** Runs one registered handler per job: PoisonError dead-letters on the first failure, anything else is retried by the queue's policy. */
  async runHandler(h: JobHandler, ctx: JobContext, jobs: Job<object>[]): Promise<Array<{ id: string; status: 'completed' | 'failed' | 'deadletter' }>> {
    const out: Array<{ id: string; status: 'completed' | 'failed' | 'deadletter' }> = [];
    for (const job of jobs) {
      try {
        if (h.queue.name !== JOB_QUEUES.purgeOrganization.name && await this.drained(ctx.db, job.data)) {
          this.log.warn(`drained ${h.queue.name} job ${job.id}: organization is deleted`); // R-3.0b-2/-4: no handler runs for a soft-deleted tenant
          out.push({ id: job.id, status: 'completed' });
          continue;
        }
        await h.handle(job.data, ctx, { id: job.id });
        out.push({ id: job.id, status: 'completed' });
      } catch (e) {
        const poison = e instanceof PlatformPoisonError;
        this.log.error(`${poison ? 'poison' : 'retryable'} failure in ${h.queue.name} job ${job.id}: ${(e as Error).message}`);
        out.push({ id: job.id, status: poison ? 'deadletter' : 'failed' });
      }
    }
    return out;
  }

  async stop(): Promise<void> {
    for (const t of this.periodicTimers) clearInterval(t);
    this.periodicTimers.length = 0;
    await Promise.allSettled(this.periodicRuns);
    if (this.timer) clearInterval(this.timer);
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    await this.purgeRun?.catch(() => undefined);
    if (this.boss) await this.boss.stop({ graceful: true, timeout: 15_000 }).catch(() => undefined);
    await Promise.all(this.pools.map((p) => p.end().catch(() => undefined)));
    this.sender.setBoss(undefined);
    this.boss = undefined;
    this.pools = [];
  }

  onApplicationShutdown(): Promise<void> { return this.stop(); }
}
