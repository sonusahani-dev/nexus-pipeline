// Task 3.18 gate helpers (not a test file). A REAL pipeline without queue consumers: the HTTP ingest API (bootApp), the REAL worker composition (WorkerModule: real event
// writers, real handlers in the JobHandlerRegistry, real pg-boss producer on the worker role), and a `pump` that feeds the stored job payloads to the registered
// handlers exactly as the worker would (optionally more than once: at-least-once redelivery). Direct statements run through the owner role under tenant context.
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PgBoss } from 'pg-boss';
import { requireEnv } from '@nexus/database';
import { WorkerModule } from '../src/worker.module.js';
import { JobHandlerRegistry, JOB_QUEUES, PgBossJobSender, type JobContext } from '../src/modules/platform/index.js';
import { RUNTIME_BOSS_OPTIONS } from '../src/modules/platform/queue.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { processIngestRequest } from '../src/modules/telemetry/process-request.js';
import { bootApp, dbs, inboxRows, pools, type Booted } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { jobs } from './fast-path-util.js';

export { ownerQuery, jobs };

export interface Pipeline {
  api: Booted;
  registry: JobHandlerRegistry;
  telemetry: TelemetryService;
  ctx: JobContext;
  /** Processes every inbox row of the organization that is not yet processed (`times` deliveries each, concurrently). Returns the number of requests handled. */
  processInbox(orgId: string, times?: number): Promise<number>;
  /** Runs the handlers of `queues` (default: the incident chain) for every stored job of the organization until no unseen job remains; each job is delivered `times` times. */
  pump(orgId: string, opts?: { queues?: string[]; times?: number }): Promise<number>;
  stop(): Promise<void>;
}

export const CHAIN = [JOB_QUEUES.ruleFastPath.name, JOB_QUEUES.processRuleFiring.name];

export async function bootPipeline(): Promise<Pipeline> {
  const api = await bootApp();
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: false });
  const boss = new PgBoss({ connectionString: requireEnv('DATABASE_URL_WORKER'), max: 3, application_name: 'nexus-gate', supervise: false, ...RUNTIME_BOSS_OPTIONS });
  boss.on('error', () => undefined);
  await boss.start();
  const sender = app.get(PgBossJobSender);
  sender.setBoss(boss);
  const registry = app.get(JobHandlerRegistry);
  const telemetry = app.get(TelemetryService);
  const ctx: JobContext = { db: dbs.worker, log: new Logger('gate'), sender };
  const handled = new Set<string>();
  const done = new Set<string>(); // inbox request ids already processed once

  const processInbox: Pipeline['processInbox'] = async (orgId, times = 1) => {
    let n = 0;
    for (const row of await inboxRows(orgId)) {
      if (done.has(row.id)) continue;
      done.add(row.id);
      const job = { requestId: row.id, organizationId: orgId, receivedAt: row.receivedAt.toISOString() };
      await Promise.all(Array.from({ length: times }, () => processIngestRequest(dbs.worker, telemetry, job)));
      n++;
    }
    return n;
  };

  const pump: Pipeline['pump'] = async (orgId, opts = {}) => {
    const queues = opts.queues ?? CHAIN;
    const times = opts.times ?? 1;
    let total = 0;
    for (let round = 0; round < 10; round++) {
      let progressed = false;
      for (const q of queues) {
        const h = registry.handlers().find((x) => x.queue.name === q);
        if (!h) throw new Error(`no handler registered for ${q}`);
        for (const j of await jobs(orgId, q)) {
          if (handled.has(j.id)) continue;
          handled.add(j.id);
          progressed = true;
          total++;
          for (let i = 0; i < times; i++) await h.handle(j.data, ctx, { id: j.id });
        }
      }
      if (!progressed) break;
    }
    return total;
  };

  return {
    api, registry, telemetry, ctx, processInbox, pump,
    async stop() {
      sender.setBoss(undefined);
      await boss.stop({ graceful: true, timeout: 5000 }).catch(() => undefined);
      await app.close();
      await api.close();
      await Promise.all(Object.values(pools).map((p) => p.end()));
    },
  };
}

export const count = async (orgId: string, table: string, where = 'TRUE', params: unknown[] = []): Promise<number> =>
  Number((await ownerQuery(orgId, `SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1 AND ${where.replace(/\$(\d+)/g, (_m, i: string) => `$${Number(i) + 1}`)}`, [orgId, ...params])).rows[0].n);
