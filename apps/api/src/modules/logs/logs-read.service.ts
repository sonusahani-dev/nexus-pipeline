import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { CLOCK, CONFIG, DB_APP, ProblemException, type AppConfig, type Clock } from '../platform/index.js';
import { CHAIN_CAP, decodeCursor, encodeCursor } from './cursor.js';
import { compileList, toDrizzle } from './query-compiler.js';
import { canonicalQuery, parseQuery, QueryParseError, type ParsedQuery } from './query-dsl.js';

export const LOGS_QUERY_OPTIONS = Symbol('LOGS_QUERY_OPTIONS');
/** `testSlowdownMs` is the test seam for the timeout path (0 in production): it sleeps inside the tenant transaction after the timeout is set. */
export interface LogsQueryOptions { statementTimeoutMs: number; testSlowdownMs: number }
export const DEFAULT_LOGS_QUERY_OPTIONS: LogsQueryOptions = { statementTimeoutMs: 5000, testSlowdownMs: 0 };

export const LOGS_RETENTION_MS = 7 * 86_400_000;
const FUTURE_SKEW_MS = 5 * 60_000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i;

export interface LogItem {
  id: string; occurred_at: string; received_at: string; severity: string; service: string; message: string; message_truncated: boolean;
  body: unknown; body_truncated: boolean; logger: string | null; trace_id: string | null; span_id: string | null; release: string | null;
  attributes: unknown; flags: string[];
}
export interface LogPage { items: LogItem[]; next_cursor: string | null; truncated: boolean; effective_window: { from: string; to: string } }
export interface LogListParams { project?: unknown; environment?: unknown; from?: unknown; to?: unknown; q?: unknown; limit?: unknown; cursor?: unknown }

const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
const badRequest = (code: string, detail: string, extra: Record<string, unknown> = {}) => new ProblemException(400, code, detail, {}, extra);
const pgCode = (e: unknown): string | undefined => { const x = e as { code?: string; cause?: { code?: string } }; return x?.code ?? x?.cause?.code; };

function parseTime(name: string, v: unknown): Date {
  if (typeof v !== 'string' || v.length === 0) throw badRequest('time_range_required', `'${name}' is required (RFC 3339); every log query needs a time range`);
  if (!RFC3339.test(v) || Number.isNaN(Date.parse(v))) throw badRequest('invalid_time', `'${name}' must be an RFC 3339 timestamp`);
  return new Date(v);
}

/**
 * Read side of the logs module. Tenant-scoped: the organization is the validated membership's (never a query value); project and
 * environment are verified inside the tenant transaction (404 otherwise). Every query is time-bounded, parameterized, capped, and runs under
 * a statement timeout. Text search is NOT implemented: the S-4 architecture is an explicit decision gate (FD-4, task 3.14a).
 */
@Injectable()
export class LogsReadService {
  private readonly log = new Logger('LogsReadService');

  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGS_QUERY_OPTIONS) private readonly opts: LogsQueryOptions,
  ) {}

  async list(orgId: string, p: LogListParams): Promise<LogPage> {
    // ---- 1. validate everything that needs no database -------------------------------------------------------------------
    if (typeof p.project !== 'string' || p.project === '') throw badRequest('project_required', "'project' is required");
    if (typeof p.environment !== 'string' || p.environment === '') throw badRequest('environment_required', "'environment' is required");
    const from = parseTime('from', p.from);
    const to = parseTime('to', p.to);
    const now = this.clock.now();
    if (to.getTime() <= from.getTime()) throw badRequest('invalid_window', "'to' must be after 'from'");
    if (to.getTime() > now + FUTURE_SKEW_MS) throw badRequest('invalid_window', "'to' must not be more than 5 minutes in the future");
    if (to.getTime() - from.getTime() > LOGS_RETENTION_MS) throw badRequest('window_too_large', 'the window may not exceed the 7-day retention');
    let limit = DEFAULT_LIMIT;
    if (p.limit !== undefined) {
      const l = typeof p.limit === 'string' && /^\d{1,6}$/.test(p.limit) ? Number(p.limit) : NaN;
      if (!Number.isInteger(l) || l < 1) throw badRequest('invalid_limit', "'limit' must be a positive integer");
      limit = Math.min(l, MAX_LIMIT);
    }
    if (p.q !== undefined && typeof p.q !== 'string') throw badRequest('invalid_query', "'q' must be a single string", { position: 0, message: "'q' must be a single string" });
    if (p.cursor !== undefined && typeof p.cursor !== 'string') throw badRequest('invalid_cursor', 'cursor is not valid for this query');
    let parsed: ParsedQuery;
    try { parsed = parseQuery((p.q as string | undefined) ?? ''); } catch (e) {
      if (e instanceof QueryParseError) throw badRequest('invalid_query', `${e.message} (position ${e.position})`, { position: e.position, message: e.message });
      throw e;
    }
    if (parsed.textTerms.length > 0) {
      throw badRequest('text_search_unavailable', 'free-text search is not available yet; filter with service:, level:, release:, trace_id:, span_id:, logger: or attr.<key>:', { position: parsed.textTerms[0]!.position });
    }
    if (!isUuid(p.project) || !isUuid(p.environment)) throw notFound();
    const projectId = p.project;
    const environmentId = p.environment;
    const filter = [orgId, projectId, environmentId, from.toISOString(), to.toISOString(), canonicalQuery(parsed)];
    const cursor = typeof p.cursor === 'string' && p.cursor !== '' ? decodeCursor(this.cfg.sessionSecret, p.cursor, filter) : null;
    const effectiveFrom = new Date(Math.max(from.getTime(), now - LOGS_RETENTION_MS));
    const effective_window = { from: effectiveFrom.toISOString(), to: to.toISOString() };

    // ---- 2. execute inside the tenant transaction ------------------------------------------------------------------------
    try {
      return await withTenant(this.db, orgId, async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.trunc(this.opts.statementTimeoutMs)}`));
        await this.requireScope(tx, orgId, projectId, environmentId);
        const wanted = [...new Set(parsed.terms.filter((t) => t.field === 'service').map((t) => t.values[0]!))];
        const serviceIds = new Map<string, string>();
        if (wanted.length > 0) {
          const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services)
            .where(and(eq(schema.services.organizationId, orgId), eq(schema.services.projectId, projectId), inArray(schema.services.name, wanted)));
          for (const r of rows) serviceIds.set(r.name, r.id);
        }
        // unknown service => empty result, indistinguishable from "no logs" (no existence oracle)
        if (parsed.terms.some((t) => t.field === 'service' && !t.negated && !serviceIds.has(t.values[0]!))) return { items: [], next_cursor: null, truncated: false, effective_window };

        const n = cursor?.n ?? 0;
        const pageLimit = Math.min(limit, CHAIN_CAP - n);
        const compiled = compileList({ organizationId: orgId, projectId, environmentId, from: effectiveFrom, to, terms: parsed.terms, serviceIds, ...(cursor ? { after: { t: cursor.t, id: cursor.id } } : {}), limit: pageLimit + 1 });
        if (this.opts.testSlowdownMs > 0) await tx.execute(sql`select pg_sleep(${this.opts.testSlowdownMs / 1000})`);
        const res = await tx.execute(toDrizzle(compiled));
        const rows = res.rows as unknown as RawRow[];
        const hasMore = rows.length > pageLimit;
        const page = rows.slice(0, pageLimit);
        const names = await this.serviceNames(tx, orgId, [...new Set(page.map((r) => r.service_id))]);
        const items = page.map((r) => toItem(r, names.get(r.service_id) ?? ''));
        const last = page[page.length - 1];
        const total = n + page.length;
        if (hasMore && last && total >= CHAIN_CAP) return { items, next_cursor: null, truncated: true, effective_window };
        const next = hasMore && last ? encodeCursor(this.cfg.sessionSecret, { t: last.occurred_at_us, id: last.id, n: total }, filter) : null;
        return { items, next_cursor: next, truncated: false, effective_window };
      });
    } catch (e) {
      if (pgCode(e) === '57014') {
        // never log the query text (it may contain customer identifiers): only the tenant-agnostic fact
        this.log.warn(`log query exceeded the statement timeout (${this.opts.statementTimeoutMs} ms)`);
        throw new ProblemException(422, 'query_too_expensive', 'the query took too long: narrow the time range or add service:, level: or trace_id: filters');
      }
      throw e;
    }
  }

  async detail(orgId: string, id: string, occurredAt: unknown): Promise<LogItem> {
    if (!isUuid(id)) throw notFound();
    if (typeof occurredAt !== 'string' || !RFC3339.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) throw badRequest('invalid_occurred_at', "'occurred_at' is required (RFC 3339): it selects the partition");
    const t = new Date(occurredAt);
    try {
      return await withTenant(this.db, orgId, async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.trunc(this.opts.statementTimeoutMs)}`));
        const res = await tx.execute(sql`select id, occurred_at, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as occurred_at_us, received_at, severity, service_id, message, false as message_truncated, body, false as body_truncated, logger, trace_id, span_id, release, attributes, flags
          from log_records where organization_id = ${orgId}::uuid and id = ${id}::uuid and occurred_at >= ${t.toISOString()}::timestamptz and occurred_at < ${new Date(t.getTime() + 1).toISOString()}::timestamptz limit 1`);
        const row = (res.rows as unknown as RawRow[])[0];
        if (!row) throw notFound();
        const names = await this.serviceNames(tx, orgId, [row.service_id]);
        return toItem(row, names.get(row.service_id) ?? '');
      });
    } catch (e) {
      if (pgCode(e) === '57014') throw new ProblemException(422, 'query_too_expensive', 'the query took too long');
      throw e;
    }
  }

  private async requireScope(tx: TenantTx, orgId: string, projectId: string, environmentId: string): Promise<void> {
    const org = await tx.select({ id: schema.organizations.id }).from(schema.organizations).where(and(eq(schema.organizations.id, orgId), sql`${schema.organizations.deletedAt} is null`));
    if (org.length === 0) throw notFound();
    const proj = await tx.select({ id: schema.projects.id }).from(schema.projects).where(and(eq(schema.projects.organizationId, orgId), eq(schema.projects.id, projectId)));
    if (proj.length === 0) throw notFound();
    const env = await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), eq(schema.environments.id, environmentId), eq(schema.environments.projectId, projectId)));
    if (env.length === 0) throw notFound();
  }

  private async serviceNames(tx: TenantTx, orgId: string, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.select({ id: schema.services.id, name: schema.services.name }).from(schema.services).where(and(eq(schema.services.organizationId, orgId), inArray(schema.services.id, ids)));
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}

interface RawRow {
  id: string; occurred_at: Date; occurred_at_us: string; received_at: Date; severity: string; service_id: string; message: string; message_truncated: boolean;
  body: unknown; body_truncated: boolean; logger: string | null; trace_id: string | null; span_id: string | null; release: string | null; attributes: unknown; flags: string[];
}
const toItem = (r: RawRow, service: string): LogItem => ({
  id: r.id, occurred_at: new Date(r.occurred_at).toISOString(), received_at: new Date(r.received_at).toISOString(), severity: r.severity, service,
  message: r.message, message_truncated: r.message_truncated, body: r.body ?? null, body_truncated: r.body_truncated, logger: r.logger, trace_id: r.trace_id,
  span_id: r.span_id, release: r.release, attributes: r.attributes ?? {}, flags: r.flags ?? [],
});
