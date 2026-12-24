// AST to parameterized SQL (plan B1.3). The ONLY strings concatenated into SQL text are column names, operators and `$n` placeholders from this
// file; every user-derived value (service ids, release, trace id, attribute keys and values, timestamps, cursor) is a bind parameter.
import { sql, type SQL } from 'drizzle-orm';
import type { FieldTerm } from './query-dsl.js';

export interface Compiled { text: string; params: unknown[] }

export interface ListQuery {
  organizationId: string; projectId: string; environmentId: string;
  from: Date; to: Date;
  terms: FieldTerm[];
  /** service name -> id for names that exist in the project (the caller short-circuits positive unknown names before executing) */
  serviceIds: ReadonlyMap<string, string>;
  /** keyset position: rows strictly older than (t, id); `t` is a microsecond ISO string from the previous page */
  after?: { t: string; id: string };
  limit: number;
}

const COLUMN: Record<string, string> = { release: 'release', trace_id: 'trace_id', span_id: 'span_id', logger: 'logger' };
export const LIST_COLUMNS = `id, occurred_at, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at_us, received_at, severity, service_id, left(message, 2048) AS message, length(message) > 2048 AS message_truncated, CASE WHEN body IS NOT NULL AND octet_length(body::text) > 2048 THEN NULL ELSE body END AS body, body IS NOT NULL AND octet_length(body::text) > 2048 AS body_truncated, logger, trace_id, span_id, release, attributes, flags`;

export function compileList(q: ListQuery): Compiled {
  const params: unknown[] = [];
  const p = (v: unknown, cast: string): string => { params.push(v); return `$${params.length}::${cast}`; };
  const where: string[] = [
    `organization_id = ${p(q.organizationId, 'uuid')}`,
    `project_id = ${p(q.projectId, 'uuid')}`,
    `environment_id = ${p(q.environmentId, 'uuid')}`,
    `occurred_at >= ${p(q.from.toISOString(), 'timestamptz')}`,
    `occurred_at < ${p(q.to.toISOString(), 'timestamptz')}`,
  ];
  for (const t of q.terms) {
    switch (t.field) {
      case 'service': {
        const id = q.serviceIds.get(t.values[0]!);
        if (!id) { if (!t.negated) where.push('false'); break; } // unknown positive name matches nothing; unknown negated name excludes nothing
        where.push(`service_id ${t.negated ? '<>' : '='} ${p(id, 'uuid')}`);
        break;
      }
      case 'level': {
        const list = t.values.map((v) => p(v, 'text')).join(', ');
        where.push(`severity ${t.negated ? 'NOT IN' : 'IN'} (${list})`);
        break;
      }
      case 'attr': {
        const key = p(t.key, 'text');
        const val = p(t.values[0], 'text');
        where.push(t.negated ? `(attributes ->> ${key}) IS DISTINCT FROM ${val}` : `(attributes ->> ${key}) = ${val}`);
        break;
      }
      default: {
        const col = COLUMN[t.field]!;
        const val = p(t.values[0], 'text');
        where.push(t.negated ? `${col} IS DISTINCT FROM ${val}` : `${col} = ${val}`);
      }
    }
  }
  if (q.after) where.push(`(occurred_at, id) < (${p(q.after.t, 'timestamptz')}, ${p(q.after.id, 'uuid')})`);
  const limit = p(q.limit, 'int');
  return { text: `SELECT ${LIST_COLUMNS} FROM log_records WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC, id DESC LIMIT ${limit}`, params };
}

/** Converts a Compiled statement (text with `$n::type` placeholders emitted by this module) into a drizzle SQL object with real bind parameters. */
export function toDrizzle(c: Compiled): SQL {
  const parts = c.text.split(/(\$\d+)(?=::)/);
  const chunks: SQL[] = [];
  for (const part of parts) {
    const m = /^\$(\d+)$/.exec(part);
    if (m) chunks.push(sql`${c.params[Number(m[1]) - 1]}`);
    else if (part) chunks.push(sql.raw(part));
  }
  return sql.join(chunks, sql.raw(''));
}
