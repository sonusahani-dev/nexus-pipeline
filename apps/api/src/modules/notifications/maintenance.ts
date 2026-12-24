import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNotNull, ne, or, sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { z } from 'zod';
import { CryptoError, JOB_QUEUES, JobHandlerRegistry, KEYRING, PoisonError, channelAad, type JobContext, type JobHandler, type Keyring, type PeriodicTask } from '../platform/index.js';

const C = schema.notificationChannels;

/** Crash recovery: deliveries stuck in queued/sending/retrying whose job vanished (worker killed between T1 and T2, queue loss) are re-enqueued. The deliver handler is idempotent, so a spurious re-enqueue is a no-op. */
@Injectable()
export class RecoverDeliveriesTask implements PeriodicTask {
  readonly name = 'recover-notification-deliveries';
  readonly everyMs = 60_000;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry) { registry.registerPeriodic(this); }

  async run(ctx: JobContext): Promise<void> { await this.recover(ctx); }

  async recover(ctx: Pick<JobContext, 'db' | 'sender'>): Promise<number> {
    // Definer function (0013): ids only, active states only, no tenant context needed and none granted.
    const r = await ctx.db.execute(sql`select organization_id, delivery_id from public.notification_stale_deliveries(200)`);
    let n = 0;
    for (const row of r.rows as Array<{ organization_id: string; delivery_id: string }>) {
      await ctx.sender.send(null, JOB_QUEUES.deliverNotification, { organizationId: row.organization_id, deliveryId: row.delivery_id }, { singletonKey: `dn-recover:${row.delivery_id}`, singletonSeconds: 120 });
      n++;
    }
    return n;
  }
}

export const PURGE_BATCH = 5000;
export const RETENTION_DAYS = 30;

/** Runs the definer purge in batches until a batch comes back short (the function enforces the 30-day floor itself). */
export async function purgeNotificationDeliveries(db: Db, opts: { retentionDays?: number; batch?: number; maxBatches?: number } = {}): Promise<number> {
  const days = Math.max(opts.retentionDays ?? RETENTION_DAYS, RETENTION_DAYS);
  const batch = opts.batch ?? PURGE_BATCH;
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 20); i++) {
    const r = await db.execute(sql`select public.purge_notification_deliveries(now() - make_interval(days => ${days}), ${batch}) as n`);
    const n = Number((r.rows[0] as { n: number }).n);
    total += n;
    if (n < batch) break;
  }
  return total;
}

@Injectable()
export class PurgeDeliveriesTask implements PeriodicTask {
  readonly name = 'purge-notification-deliveries';
  readonly everyMs = 60 * 60_000;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry) { registry.registerPeriodic(this); }
  async run(ctx: Pick<JobContext, 'db'>): Promise<void> { await purgeNotificationDeliveries(ctx.db); }
}

const rotatePayload = z.object({ organizationId: z.string().regex(/^[0-9a-f-]{36}$/i) });
export interface RotateResult { rotated: number; failed: number }

/**
 * `rotate-channel-keys` (maintenance, singleton per organization): re-seals every channel ciphertext whose key id differs from the current key.
 * Rotation = add the new key to NEXUS_ENCRYPTION_KEYS, set it current, enqueue this job per organization, retire the old key once none is left.
 * Idempotent (rows already on the current key are not selected); a row that cannot be opened (retired key, tampering) is counted, left untouched
 * and makes the job dead-letter after the others committed.
 */
@Injectable()
export class RotateChannelKeysHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.rotateChannelKeys;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Inject(KEYRING) private readonly keyring: Keyring) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> {
    const r = await this.run(data, ctx);
    if (r.failed > 0) throw new PoisonError(`${r.failed} channel(s) could not be re-encrypted (key unavailable or ciphertext invalid)`);
  }

  async run(data: unknown, ctx: Pick<JobContext, 'db'>): Promise<RotateResult> {
    const p = rotatePayload.safeParse(data);
    if (!p.success) throw new PoisonError('rotate-channel-keys payload is malformed');
    const org = p.data.organizationId;
    const cur = this.keyring.currentKeyId;
    return withTenant(ctx.db, org, async (tx) => {
      const rows = await tx.select().from(C).where(and(eq(C.organizationId, org), or(and(isNotNull(C.keyId), ne(C.keyId, cur)), and(isNotNull(C.secretKeyId), ne(C.secretKeyId, cur))))).limit(500).for('update');
      let rotated = 0; let failed = 0;
      for (const ch of rows) {
        try {
          const set: Partial<typeof C.$inferInsert> = {};
          if (ch.configEncrypted && ch.keyId) { const s = this.keyring.reseal(ch.configEncrypted, ch.keyId, channelAad(org, ch.id, ch.type, 'config')); if (s) { set.configEncrypted = s.blob; set.keyId = s.keyId; } }
          if (ch.secretEncrypted && ch.secretKeyId) { const s = this.keyring.reseal(ch.secretEncrypted, ch.secretKeyId, channelAad(org, ch.id, ch.type, 'secret')); if (s) { set.secretEncrypted = s.blob; set.secretKeyId = s.keyId; } }
          if (Object.keys(set).length) { await tx.update(C).set({ ...set, updatedAt: new Date() }).where(and(eq(C.organizationId, org), eq(C.id, ch.id))); rotated++; }
        } catch (e) {
          if (!(e instanceof CryptoError)) throw e;
          failed++;
        }
      }
      return { rotated, failed };
    });
  }
}
