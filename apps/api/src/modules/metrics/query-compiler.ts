import { sql, type SQL } from 'drizzle-orm';

export const AGGREGATIONS = ['avg', 'min', 'max', 'sum', 'rate'] as const;
export type Aggregation = (typeof AGGREGATIONS)[number];
export const STEPS_SECONDS = { '10s': 10, '1m': 60, '5m': 300, '15m': 900, '1h': 3600 } as const;

/** The aggregate expression comes from a closed set keyed by the validated enum: nothing user-supplied is ever spliced into SQL text. */
function aggExpr(agg: Aggregation, stepSeconds: number): SQL {
  switch (agg) {
    case 'avg': return sql`avg(value)`;
    case 'min': return sql`min(value)`;
    case 'max': return sql`max(value)`;
    case 'sum': return sql`sum(value)`;
    case 'rate': return sql`sum(value) / ${stepSeconds}::double precision`; // per second; only meaningful (and only allowed) for sum_delta series
  }
}

export interface PointsQuery { organizationId: string; seriesIds: string[]; from: Date; to: Date; stepSeconds: number; agg: Aggregation }

/**
 * Bucketed aggregation of raw points (bucket start = epoch-aligned multiple of the step). Every value is a bind parameter; the only literals in the
 * text are fixed keywords and column names. Time range is half-open [from, to).
 */
export function compilePoints(q: PointsQuery): SQL {
  const ids = sql.join(q.seriesIds.map((id) => sql`${id}::uuid`), sql`, `);
  return sql`select series_id, (floor(extract(epoch from occurred_at))::bigint / ${q.stepSeconds}::bigint) * ${q.stepSeconds}::bigint as bucket, ${aggExpr(q.agg, q.stepSeconds)} as v
    from metric_points
    where organization_id = ${q.organizationId}::uuid and series_id in (${ids})
      and occurred_at >= ${q.from.toISOString()}::timestamptz and occurred_at < ${q.to.toISOString()}::timestamptz
    group by 1, 2 order by 1, 2`;
}
