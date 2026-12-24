import { Logger } from '@nestjs/common';
import type pg from 'pg';
import { addDays, ensurePartitions, PARTITIONED_TABLES, partitionsAhead, retirePartitions, utcDay, type PartitionedTable } from '@nexus/database';

/**
 * Retention in days (proposals A-8): inbox 72 h, error events 30 days, logs 7 days (plan B1.2). Provision ahead so inserts never hit a
 * missing partition (ADR-002). To add another partitioned table: add it to PARTITIONED_TABLES (packages/database/src/partitions.ts) and give it
 * an entry here; the loop below, global-setup and the partition tests iterate over PARTITIONED_TABLES.
 */
export const RETENTION_DAYS: Record<PartitionedTable, number> = { ingest_requests: 3, error_events: 30, log_records: 7, metric_points: 30 };
export const PROVISION_AHEAD_DAYS = 3;

export interface MaintenanceReport {
  provisioned: string[];
  retired: string[];
  finalized: string[];
  /** Work that could not complete now (lock contention, provisioning errors): retried by the next run, alert-worthy if persistent. */
  problems: unknown[];
  /** Whole future days with an attached partition per table (`partitions_ahead{table}`); alert when < 2. */
  partitionsAhead: Partial<Record<PartitionedTable, number>>;
}

const log = new Logger('PartitionMaintenance');

/** Runs as nexus_maint (member of nexus_partitioner). Idempotent; one runner at a time via the advisory lock inside ensurePartitions. */
export async function runPartitionMaintenance(maint: pg.Pool, now: Date = new Date()): Promise<MaintenanceReport> {
  const report: MaintenanceReport = { provisioned: [], retired: [], finalized: [], problems: [], partitionsAhead: {} };
  const today = utcDay(now);
  for (const parent of PARTITIONED_TABLES) {
    const p = await ensurePartitions(maint, { parent, fromDay: addDays(today, -1), days: PROVISION_AHEAD_DAYS + 2 });
    report.provisioned.push(...p.created);
    report.problems.push(...p.failed);
    const r = await retirePartitions(maint, { parent, olderThan: addDays(today, -RETENTION_DAYS[parent]) });
    report.retired.push(...r.dropped);
    report.finalized.push(...r.finalized);
    report.problems.push(...r.deferred);
    const ahead = await partitionsAhead(maint, parent, now);
    report.partitionsAhead[parent] = ahead;
    log.log(`partitions_ahead table=${parent} value=${ahead}`);
  }
  return report;
}
