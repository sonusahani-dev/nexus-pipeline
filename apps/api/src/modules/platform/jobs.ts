import { Injectable, Logger } from '@nestjs/common';
import type { PgBoss } from 'pg-boss';
import type { Db, TenantTx } from '@nexus/database';
import type { QueueDef } from './job-queues.js';
import { bossDbFromTx } from './queue.js';

/**
 * Worker job framework (Phase 3). Feature modules register handlers and periodic tasks in the JobHandlerRegistry (a provider every
 * module can inject); the worker entrypoint starts one pg-boss consumer per registered handler. Producers enqueue through JobSender,
 * INSIDE the caller's tenant transaction when one is passed, so the business row and the job commit or roll back together.
 *
 * Handler contract: payloads carry ids only (never secrets or business data); `organizationId` in a payload is UNTRUSTED until the
 * referenced row has been loaded under that tenant's RLS context (a row that is not visible is a PoisonError); handlers must be
 * idempotent (at-least-once delivery); throw PoisonError for deterministic failures (dead-letter on the first failure), anything else retries.
 */
export interface JobContext {
  /** Worker-role database handle (nexus_worker). */
  db: Db;
  log: Logger;
  sender: JobSender;
}

export interface JobHandler<T = unknown> {
  readonly queue: QueueDef;
  handle(data: T, ctx: JobContext, job: { id: string }): Promise<void>;
}

export interface PeriodicTask {
  readonly name: string;
  readonly everyMs: number;
  /** Never overlaps with itself inside one process. Must be safe to run on several workers at once (idempotent, SKIP LOCKED or singleton jobs). */
  run(ctx: JobContext): Promise<void>;
}

export interface SendOptions {
  /** pg-boss singleton key: at most one queued/active job per key while singletonSeconds applies. */
  singletonKey?: string;
  singletonSeconds?: number;
  /** Seconds from now, or an absolute date. */
  startAfter?: number | Date;
  /** pg-boss per-job retention: seconds a job may wait in created/retry before maintenance deletes it unprocessed (default 14 days). */
  retentionSeconds?: number;
  /** pg-boss per-job: seconds a completed job is kept (default 7 days). */
  deleteAfterSeconds?: number;
}

/**
 * Periodic tick jobs (evaluate-rules, correlation-sweep, infer/prune-service-dependencies) are only meaningful for a few ticks: a stale tick is worthless
 * (the next tick supersedes it). Without a bound, ticks produced while consumers lag or are absent pile up for the 14-day default retention and
 * finished ticks stay 7 days (task 3.18 finding). Per-job options need no queue update, so no owner-run `queue:install` step.
 */
export const tickJobRetention = (retentionSeconds: number): Pick<SendOptions, 'retentionSeconds' | 'deleteAfterSeconds'> => ({ retentionSeconds, deleteAfterSeconds: 3600 });

export interface JobSender {
  /** With `tx`: the job row is inserted in that transaction (transactional outbox). Without: on pg-boss's own connection (sweepers). Returns null when a singleton suppressed the job. */
  send(tx: TenantTx | null, queue: QueueDef, data: object, opts?: SendOptions): Promise<string | null>;
}
export const JOB_SENDER = Symbol('JOB_SENDER');

/** pg-boss backed sender. The process that owns the PgBoss instance (API: PlatformModule, worker: WorkerService) calls setBoss(). */
@Injectable()
export class PgBossJobSender implements JobSender {
  private boss?: PgBoss;
  setBoss(boss: PgBoss | undefined): void { this.boss = boss; }

  async send(tx: TenantTx | null, queue: QueueDef, data: object, opts: SendOptions = {}): Promise<string | null> {
    if (!this.boss) throw new Error('job sender is not started (no pg-boss instance)');
    return this.boss.send(queue.name, data, { ...(tx ? { db: bossDbFromTx(tx) } : {}), ...opts });
  }
}

@Injectable()
export class JobHandlerRegistry {
  private readonly byQueue = new Map<string, JobHandler>();
  private readonly tasks = new Map<string, PeriodicTask>();

  /** One handler per queue; a second registration is a wiring bug and throws. */
  register<T>(h: JobHandler<T>): void {
    const existing = this.byQueue.get(h.queue.name);
    if (existing && existing !== (h as JobHandler)) throw new Error(`a handler for queue '${h.queue.name}' is already registered`);
    this.byQueue.set(h.queue.name, h as JobHandler);
  }

  registerPeriodic(t: PeriodicTask): void {
    const existing = this.tasks.get(t.name);
    if (existing && existing !== t) throw new Error(`a periodic task named '${t.name}' is already registered`);
    this.tasks.set(t.name, t);
  }

  unregister(queueName: string): void { this.byQueue.delete(queueName); }
  handlers(): JobHandler[] { return [...this.byQueue.values()]; }
  periodic(): PeriodicTask[] { return [...this.tasks.values()]; }
}
