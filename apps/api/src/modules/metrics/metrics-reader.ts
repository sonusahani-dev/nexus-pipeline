import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { TenantTx } from '@nexus/database';
import { ATTRIBUTE_KEY, MAX_ATTRIBUTE_VALUE_CHARS } from './series-key.js';

export type ReaderAggregation = 'avg' | 'min' | 'max' | 'sum';
export const READER_MAX_WINDOW_MS = 24 * 3_600_000;
export const READER_MAX_ATTRIBUTE_FILTERS = 3;

export interface AggregateParams {
  projectId: string;
  environmentId: string;
  seriesName: string;
  aggregation: ReaderAggregation;
  /** Half-open [from, to), at most 24 hours. */
  window: { from: Date; to: Date };
  serviceId?: string;
  /** Optional equality filters on series attributes (at most 3). */
  attributes?: Record<string, string>;
}
export interface AggregateResult { value: number; points: number }

/**
 * Public read interface for the rules module (the `metric_threshold` evaluator of task 3.16). Runs inside the CALLER's tenant transaction (RLS and
 * the explicit organization predicate both come from the transaction's `app.org_id`), is bounded (window of at most 24 h, at most 3 attribute
 * filters, a single aggregate row) and returns null when there are no points in the window (no data is never 0). All series of the project and
 * environment with that name (every attribute variant, optionally one service) are aggregated together over the RAW points of the window.
 */
@Injectable()
export class MetricsReader {
  async aggregate(tx: TenantTx, p: AggregateParams): Promise<AggregateResult | null> {
    const span = p.window.to.getTime() - p.window.from.getTime();
    if (!(span > 0) || span > READER_MAX_WINDOW_MS) throw new RangeError('metrics window must be positive and at most 24 hours');
    if (!['avg', 'min', 'max', 'sum'].includes(p.aggregation)) throw new RangeError('unsupported aggregation');
    const attrs = Object.entries(p.attributes ?? {});
    if (attrs.length > READER_MAX_ATTRIBUTE_FILTERS) throw new RangeError('too many attribute filters');
    for (const [k, v] of attrs) if (!ATTRIBUTE_KEY.test(k) || typeof v !== 'string' || v.length > MAX_ATTRIBUTE_VALUE_CHARS) throw new RangeError('invalid attribute filter');
    const agg = p.aggregation === 'avg' ? sql`avg(p.value)` : p.aggregation === 'min' ? sql`min(p.value)` : p.aggregation === 'max' ? sql`max(p.value)` : sql`sum(p.value)`;
    const svc = p.serviceId ? sql`and s.service_id = ${p.serviceId}::uuid` : sql``;
    const attrSql = attrs.map(([k, v]) => sql`and s.attributes ->> ${k} = ${v}`);
    const res = await tx.execute(sql`select ${agg} as v, count(*)::int as n
      from metric_points p join metric_series s on s.organization_id = p.organization_id and s.id = p.series_id
      where p.organization_id = (select nullif(current_setting('app.org_id', true), '')::uuid)
        and s.project_id = ${p.projectId}::uuid and s.environment_id = ${p.environmentId}::uuid and s.name = ${p.seriesName} ${svc} ${sql.join(attrSql, sql` `)}
        and p.occurred_at >= ${p.window.from.toISOString()}::timestamptz and p.occurred_at < ${p.window.to.toISOString()}::timestamptz`);
    const row = res.rows[0] as { v: number | null; n: number } | undefined;
    if (!row || row.n === 0 || row.v === null) return null;
    return { value: Number(row.v), points: row.n };
  }
}
