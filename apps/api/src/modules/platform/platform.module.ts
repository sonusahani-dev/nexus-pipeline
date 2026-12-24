import { Global, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { PgBoss } from 'pg-boss';
import type pg from 'pg';
import { createPool, makeDb, type Db } from '@nexus/database';
import { type AppConfig, loadConfig } from './config.js';
import { BOSS, CLOCK, CONFIG, DB_APP, INGEST_QUEUE, systemClock } from './tokens.js';
import { PgBossIngestQueue, RUNTIME_BOSS_OPTIONS } from './queue.js';
import { HealthController } from './health.controller.js';
import { OrgDeletionRegistry } from './org-lifecycle.js';
import { JOB_SENDER, type PgBossJobSender } from './jobs.js';

/** Owns pool/boss lifecycles so shutdown is graceful (in-flight work finishes, connections close). */
@Injectable()
class Lifecycle implements OnApplicationShutdown {
  readonly pools: pg.Pool[] = [];
  boss?: PgBoss;
  async onApplicationShutdown(): Promise<void> {
    if (this.boss) await this.boss.stop({ graceful: true, timeout: 10_000 }).catch(() => undefined);
    await Promise.all(this.pools.map((p) => p.end().catch(() => undefined)));
  }
}

/**
 * Cross-cutting infrastructure (config, database pools per role, queue, clock). May be imported by every module.
 * The HTTP process uses the nexus_app role only; the worker entrypoint adds its own providers.
 */
@Global()
@Module({
  controllers: [HealthController],
  providers: [
    Lifecycle,
    OrgDeletionRegistry,
    { provide: CONFIG, useFactory: (): AppConfig => loadConfig() },
    { provide: CLOCK, useValue: systemClock },
    {
      provide: DB_APP,
      inject: [CONFIG, Lifecycle],
      useFactory: (cfg: AppConfig, life: Lifecycle): Db => { const pool = createPool(cfg.databaseUrlApp, { max: 20, applicationName: 'nexus-api' }); life.pools.push(pool); return makeDb(pool); },
    },
    {
      provide: BOSS,
      inject: [CONFIG, Lifecycle, { token: JOB_SENDER, optional: true }],
      useFactory: async (cfg: AppConfig, life: Lifecycle, sender?: PgBossJobSender): Promise<PgBoss> => {
        const boss = new PgBoss({ connectionString: cfg.databaseUrlApp, max: 5, application_name: 'nexus-api-queue', supervise: false, ...RUNTIME_BOSS_OPTIONS });
        boss.on('error', (e: Error) => console.error('pg-boss error:', e.message));
        await boss.start();
        life.boss = boss;
        sender?.setBoss(boss);
        return boss;
      },
    },
    { provide: INGEST_QUEUE, inject: [BOSS], useFactory: (boss: PgBoss) => new PgBossIngestQueue(boss) },
  ],
  exports: [CONFIG, CLOCK, DB_APP, BOSS, INGEST_QUEUE, OrgDeletionRegistry],
})
export class PlatformModule {}
export { Inject };
