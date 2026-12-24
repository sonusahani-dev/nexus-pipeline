import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import {
  OPEN_INCIDENT_STATUSES, SEVERITIES, SUPPRESSION_MAX_S, allowedTransitions, can, isIncidentStatus, isSeverity, maxSeverity, severityRank, uuidv7,
  type IncidentEventKind, type IncidentStatus, type Role, type Severity,
} from '@nexus/shared';
import type { z } from 'zod';
import { CLOCK, DB_APP, JOB_SENDER, ProblemException, recordAudit, type AuditEntry, type Clock, type JobSender } from '../platform/index.js';
import { appendEvent, assertTransition, enqueueDomainEvent, nextIncidentNumber, statusColumns, type Tx } from './incident-core.js';
import type { assigneeSchema, commentSchema, createIncidentSchema, patchIncidentSchema, suppressSchema, transitionSchema, unsuppressSchema } from './incidents.schemas.js';

/** Identity of the actor comes ONLY from the validated session and membership (req.auth / req.org), never from the URL or body. */
export interface Actor { userId: string; organizationId: string; role: Role; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

type IncidentRow = typeof schema.incidents.$inferSelect;
const I = schema.incidents;
const E = schema.incidentEvents;
const C = schema.incidentComments;
const L = schema.incidentLinks;

const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
const versionConflict = (current: number) => new ProblemException(409, 'version_conflict', 'the incident was changed by someone else: reload and retry', {}, { current_version: current });
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const TIMELINE_DEFAULT = 50;
const TIMELINE_MAX = 200;

function parseLimit(v: string | undefined, def: number, max: number): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new ProblemException(400, 'invalid_limit', `limit must be an integer between 1 and ${max}`);
  return n;
}
const invalidCursor = () => new ProblemException(400, 'invalid_cursor', 'cursor is not valid');
function decodeCursor<T extends object>(c: string | undefined): T | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as T;
  } catch { /* fall through */ }
  throw invalidCursor();
}
const encodeCursor = (v: object): string => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Microsecond-exact timestamp text produced by PostgreSQL itself (a JS Date would truncate to milliseconds and break keyset paging). */
const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;
const isTimestampText = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && TIMESTAMP_TEXT.test(v);

function strList(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
}

export interface ListQuery {
  status?: string | string[]; severity?: string | string[]; project_id?: string; environment_id?: string; service_id?: string; assignee?: string;
  q?: string; opened_from?: string; opened_to?: string; sort?: string; limit?: string; cursor?: string;
}

export function incidentView(r: IncidentRow, now: Date) {
  const status = r.status as IncidentStatus;
  return {
    id: r.id, number: r.number, title: r.title, summary: r.summary, status, severity: r.severity,
    project_id: r.projectId, environment_id: r.environmentId, service_id: r.serviceId,
    created_by_type: r.createdByType, created_by_id: r.createdById, assignee_user_id: r.assigneeUserId, correlation_key: r.correlationKey,
    opened_at: iso(r.openedAt), first_signal_at: iso(r.firstSignalAt), last_signal_at: iso(r.lastSignalAt),
    resolved_at: iso(r.resolvedAt), resolution_type: r.resolutionType, resolution_note: r.resolutionNote, postmortem: r.postmortem, postmortem_at: iso(r.postmortemAt),
    reopened_count: r.reopenedCount, last_reopened_at: iso(r.lastReopenedAt),
    suppressed_until: iso(r.suppressedUntil), suppress_reason: r.suppressReason, suppressed: !!r.suppressedUntil && r.suppressedUntil.getTime() > now.getTime(),
    version: r.version, updated_at: iso(r.updatedAt), allowed_transitions: [...allowedTransitions(status)],
  };
}

/**
 * Incident lifecycle API (plan A1.3). Every query runs inside `withTenant(db, actor.organizationId)` (organization id from req.org, never from the
 * URL or a body); a child id of another tenant is simply not visible (404, never 403). Every mutation: row lock + version check (409 version_conflict),
 * the shared state machine, one timeline event, one audit row and, for notifiable kinds, the `incident-domain-event` job, all in the SAME transaction.
 */
@Injectable()
export class IncidentsService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(JOB_SENDER) private readonly sender: JobSender) {}

  private now(): Date { return new Date(this.clock.now()); }

  // ------------------------------------------------------------------------------------------------ reads
  async list(orgId: string, userId: string, q: ListQuery) {
    const limit = parseLimit(q.limit, DEFAULT_LIMIT, MAX_LIMIT);
    const statuses = strList(q.status);
    for (const s of statuses) if (!isIncidentStatus(s)) throw new ProblemException(400, 'invalid_filter', `unknown status '${s}'`);
    const severities = strList(q.severity);
    for (const s of severities) if (!isSeverity(s)) throw new ProblemException(400, 'invalid_filter', `unknown severity '${s}'`);
    for (const [k, v] of [['project_id', q.project_id], ['environment_id', q.environment_id], ['service_id', q.service_id]] as const) {
      if (v !== undefined && !isUuid(v)) throw new ProblemException(400, 'invalid_filter', `${k} must be a UUID`);
    }
    const date = (k: string, v: string | undefined): Date | undefined => {
      if (v === undefined) return undefined;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw new ProblemException(400, 'invalid_filter', `${k} must be an ISO date`);
      return d;
    };
    const from = date('opened_from', q.opened_from);
    const to = date('opened_to', q.opened_to);
    const sort = q.sort ?? 'opened';
    if (sort !== 'opened' && sort !== 'severity') throw new ProblemException(400, 'invalid_filter', "sort must be 'opened' or 'severity'");
    let assignee: SQL | undefined;
    if (q.assignee !== undefined) {
      if (q.assignee === 'me') assignee = eq(I.assigneeUserId, userId);
      else if (q.assignee === 'unassigned') assignee = isNull(I.assigneeUserId);
      else if (isUuid(q.assignee)) assignee = eq(I.assigneeUserId, q.assignee);
      else throw new ProblemException(400, 'invalid_filter', "assignee must be 'me', 'unassigned' or a user id");
    }
    let search: SQL | undefined;
    if (q.q !== undefined && q.q.trim() !== '') {
      const term = q.q.trim().slice(0, 100);
      const pat = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const byTitle = sql`${I.title} ilike ${pat} escape '\\'`;
      search = /^#?\d{1,15}$/.test(term) ? or(eq(I.number, Number(term.replace('#', ''))), byTitle) : byTitle;
    }
    const cur = decodeCursor<{ s?: unknown; r?: unknown; t?: unknown; id?: unknown }>(q.cursor);
    let keyset: SQL | undefined;
    if (cur) {
      if (cur.s !== sort || !isTimestampText(cur.t) || !isUuid(cur.id) || (sort === 'severity' && !(typeof cur.r === 'number' && cur.r >= 1 && cur.r <= 4))) throw invalidCursor();
      keyset = sort === 'severity'
        ? sql`(${I.severityRank}, ${I.openedAt}, ${I.id}) < (${cur.r as number}::smallint, ${cur.t}::timestamptz, ${cur.id}::uuid)`
        : sql`(${I.openedAt}, ${I.id}) < (${cur.t}::timestamptz, ${cur.id}::uuid)`;
    }
    const now = this.now();
    return withTenant(this.db, orgId, async (tx) => {
      const rows = await tx.select({
        i: I, linksCount: sql<number>`(select count(*)::int from incident_links l where l.organization_id = ${I.organizationId} and l.incident_id = ${I.id} and l.removed_at is null)`,
        openedRaw: sql<string>`${I.openedAt}::text`,
      }).from(I).where(and(
        eq(I.organizationId, orgId),
        statuses.length ? inArray(I.status, statuses) : undefined, severities.length ? inArray(I.severity, severities) : undefined,
        q.project_id ? eq(I.projectId, q.project_id) : undefined, q.environment_id ? eq(I.environmentId, q.environment_id) : undefined, q.service_id ? eq(I.serviceId, q.service_id) : undefined,
        assignee, search, from ? gte(I.openedAt, from) : undefined, to ? lte(I.openedAt, to) : undefined, keyset,
      )).orderBy(...(sort === 'severity' ? [desc(I.severityRank), desc(I.openedAt), desc(I.id)] : [desc(I.openedAt), desc(I.id)])).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.i.id, number: r.i.number, title: r.i.title, status: r.i.status, severity: r.i.severity, project_id: r.i.projectId, environment_id: r.i.environmentId, service_id: r.i.serviceId,
          assignee_user_id: r.i.assigneeUserId, opened_at: iso(r.i.openedAt), last_signal_at: iso(r.i.lastSignalAt), resolved_at: iso(r.i.resolvedAt), reopened_count: r.i.reopenedCount,
          suppressed: !!r.i.suppressedUntil && r.i.suppressedUntil.getTime() > now.getTime(), links_count: r.linksCount,
        })),
        next_cursor: rows.length > limit && last ? encodeCursor({ s: sort, r: last.i.severityRank, t: last.openedRaw, id: last.i.id }) : null,
      };
    });
  }

  async summary(orgId: string, q: { project_id?: string; environment_id?: string }) {
    for (const [k, v] of [['project_id', q.project_id], ['environment_id', q.environment_id]] as const) if (v !== undefined && !isUuid(v)) throw new ProblemException(400, 'invalid_filter', `${k} must be a UUID`);
    return withTenant(this.db, orgId, async (tx) => {
      const rows = await tx.select({ status: I.status, severity: I.severity, serviceId: I.serviceId, n: sql<number>`count(*)::int` }).from(I)
        .where(and(eq(I.organizationId, orgId), inArray(I.status, [...OPEN_INCIDENT_STATUSES]), q.project_id ? eq(I.projectId, q.project_id) : undefined, q.environment_id ? eq(I.environmentId, q.environment_id) : undefined))
        .groupBy(I.status, I.severity, I.serviceId);
      const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
      const byStatus = Object.fromEntries(OPEN_INCIDENT_STATUSES.map((s) => [s, 0])) as Record<string, number>;
      const services = new Map<string, { service_id: string | null; count: number; max_severity: Severity }>();
      for (const r of rows) {
        bySeverity[r.severity as Severity] += r.n;
        byStatus[r.status] = (byStatus[r.status] ?? 0) + r.n;
        const k = r.serviceId ?? '';
        const s = services.get(k);
        if (s) { s.count += r.n; s.max_severity = maxSeverity(s.max_severity, r.severity as Severity); } else services.set(k, { service_id: r.serviceId, count: r.n, max_severity: r.severity as Severity });
      }
      return { open_by_severity: bySeverity, open_by_status: byStatus, open_by_service: [...services.values()].sort((a, b) => b.count - a.count || severityRank(b.max_severity) - severityRank(a.max_severity)) };
    });
  }

  async get(orgId: string, id: string) {
    if (!isUuid(id)) throw notFound();
    const now = this.now();
    return withTenant(this.db, orgId, async (tx) => {
      const inc = await this.load(tx, orgId, id);
      const [counts] = await tx.execute(sql`select
        (select count(*)::int from incident_links l where l.organization_id = ${orgId} and l.incident_id = ${id} and l.removed_at is null) as links_count,
        (select count(*)::int from incident_comments c where c.organization_id = ${orgId} and c.incident_id = ${id} and c.deleted_at is null) as comments_count`).then((r) => r.rows as Array<{ links_count: number; comments_count: number }>);
      let assignee: { id: string; name: string } | null = null;
      if (inc.assigneeUserId) {
        const [u] = await tx.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(eq(schema.users.id, inc.assigneeUserId));
        assignee = u ? { id: u.id, name: u.name } : { id: inc.assigneeUserId, name: '' };
      }
      return { ...incidentView(inc, now), links_count: counts?.links_count ?? 0, comments_count: counts?.comments_count ?? 0, assignee };
    });
  }

  async timeline(orgId: string, id: string, q: { limit?: string; cursor?: string }) {
    if (!isUuid(id)) throw notFound();
    const limit = parseLimit(q.limit, TIMELINE_DEFAULT, TIMELINE_MAX);
    const cur = decodeCursor<{ t?: unknown; id?: unknown }>(q.cursor);
    if (cur && (!isTimestampText(cur.t) || !isUuid(cur.id))) throw invalidCursor();
    return withTenant(this.db, orgId, async (tx) => {
      await this.load(tx, orgId, id);
      const rows = await tx.select({ e: E, actorName: schema.users.name, raw: sql<string>`${E.occurredAt}::text` }).from(E)
        .leftJoin(schema.users, and(eq(schema.users.id, E.actorId), eq(E.actorType, 'user')))
        .where(and(eq(E.organizationId, orgId), eq(E.incidentId, id), cur ? sql`(${E.occurredAt}, ${E.id}) > (${cur.t as string}::timestamptz, ${cur.id as string}::uuid)` : undefined))
        .orderBy(asc(E.occurredAt), asc(E.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({ id: r.e.id, occurred_at: iso(r.e.occurredAt), actor_type: r.e.actorType, actor_id: r.e.actorId, ...(r.actorName ? { actor_name: r.actorName } : {}), kind: r.e.kind, data: r.e.data })),
        next_cursor: rows.length > limit && last ? encodeCursor({ t: last.raw, id: last.e.id }) : null,
      };
    });
  }

  async links(orgId: string, id: string, q: { kind?: string; include_removed?: string }) {
    if (!isUuid(id)) throw notFound();
    if (q.kind !== undefined && !['error_group', 'rule_firing', 'deployment', 'metric_series', 'trace'].includes(q.kind)) throw new ProblemException(400, 'invalid_filter', 'unknown link kind');
    return withTenant(this.db, orgId, async (tx) => {
      await this.load(tx, orgId, id);
      const rows = await tx.select().from(L).where(and(eq(L.organizationId, orgId), eq(L.incidentId, id), q.kind ? eq(L.kind, q.kind) : undefined, q.include_removed === 'true' ? undefined : isNull(L.removedAt))).orderBy(asc(L.addedAt), asc(L.id)).limit(500);
      return { items: rows.map((l) => ({ id: l.id, kind: l.kind, ref_id: l.refId, ref_text: l.refText, reason: l.reason, correlator: l.correlator, correlator_version: l.correlatorVersion, evidence: l.evidence, added_by_type: l.addedByType, added_at: iso(l.addedAt), removed_at: iso(l.removedAt) })) };
    });
  }

  async comments(orgId: string, id: string, q: { limit?: string; cursor?: string }) {
    if (!isUuid(id)) throw notFound();
    const limit = parseLimit(q.limit, 100, 200);
    const cur = decodeCursor<{ t?: unknown; id?: unknown }>(q.cursor);
    if (cur && (!isTimestampText(cur.t) || !isUuid(cur.id))) throw invalidCursor();
    return withTenant(this.db, orgId, async (tx) => {
      await this.load(tx, orgId, id);
      const rows = await tx.select({ c: C, authorName: schema.users.name, raw: sql<string>`${C.createdAt}::text` }).from(C).leftJoin(schema.users, eq(schema.users.id, C.authorId))
        .where(and(eq(C.organizationId, orgId), eq(C.incidentId, id), cur ? sql`(${C.createdAt}, ${C.id}) > (${cur.t as string}::timestamptz, ${cur.id as string}::uuid)` : undefined))
        .orderBy(asc(C.createdAt), asc(C.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map((r) => commentView(r.c, r.authorName)), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.raw, id: last.c.id }) : null };
    });
  }

  // ------------------------------------------------------------------------------------------------ mutations
  async create(a: Actor, input: z.infer<typeof createIncidentSchema>, idemKey: string | null) {
    const now = this.now();
    const id = uuidv7();
    return withTenant(this.db, a.organizationId, async (tx) => {
      if (idemKey) {
        const [prior] = await tx.select().from(I).where(and(eq(I.organizationId, a.organizationId), eq(I.createdById, a.userId), eq(I.idempotencyKey, idemKey)));
        if (prior) return incidentView(prior, now);
      }
      const [project] = await tx.select({ archivedAt: schema.projects.archivedAt }).from(schema.projects).where(and(eq(schema.projects.organizationId, a.organizationId), eq(schema.projects.id, input.project_id)));
      if (!project) throw notFound();
      if (project.archivedAt) throw new ProblemException(409, 'project_archived', 'the project is archived');
      const [env] = await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, a.organizationId), eq(schema.environments.id, input.environment_id), eq(schema.environments.projectId, input.project_id)));
      if (!env) throw notFound();
      if (input.service_id) {
        const [svc] = await tx.select({ id: schema.services.id }).from(schema.services).where(and(eq(schema.services.organizationId, a.organizationId), eq(schema.services.id, input.service_id), eq(schema.services.projectId, input.project_id)));
        if (!svc) throw notFound();
      }
      const number = await nextIncidentNumber(tx, a.organizationId);
      const inserted = await tx.insert(I).values({
        id, organizationId: a.organizationId, projectId: input.project_id, environmentId: input.environment_id, serviceId: input.service_id ?? null, number, title: input.title,
        summary: input.summary ?? null, severity: input.severity, createdByType: 'user', createdById: a.userId, correlationKey: `manual:${id}`, idempotencyKey: idemKey,
        openedAt: now, firstSignalAt: now, lastSignalAt: now, updatedAt: now,
      }).onConflictDoNothing().returning();
      if (inserted.length === 0) { // lost an idempotency race: return the winner, write nothing
        const [prior] = await tx.select().from(I).where(and(eq(I.organizationId, a.organizationId), eq(I.createdById, a.userId), eq(I.idempotencyKey, idemKey ?? '')));
        if (!prior) throw new Error('incident insert conflicted without an idempotent predecessor');
        return incidentView(prior, now);
      }
      const ev = await appendEvent(tx, { organizationId: a.organizationId, incidentId: id, kind: 'created', actorType: 'user', actorId: a.userId, data: { manual: true, number, severity: input.severity } });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.created', targetType: 'incident', targetId: id, data: { number, severity: input.severity, manual: true }, ...a.audit });
      await enqueueDomainEvent(this.sender, tx, { organizationId: a.organizationId, incidentId: id, eventId: ev.id, kind: 'created', suppressed: false });
      return incidentView(inserted[0]!, now);
    });
  }

  async patch(a: Actor, id: string, input: z.infer<typeof patchIncidentSchema>) {
    return this.mutate(a, id, input.expected_version, async (tx, inc, now) => {
      const set: Record<string, unknown> = {};
      const events: Array<{ kind: IncidentEventKind; data: Record<string, unknown> }> = [];
      if (input.title !== undefined && input.title !== inc.title) { set.title = input.title; events.push({ kind: 'title_changed', data: { from: inc.title, to: input.title } }); }
      if (input.summary !== undefined && input.summary !== inc.summary) { set.summary = input.summary; events.push({ kind: 'summary_changed', data: { cleared: input.summary === null } }); }
      if (input.severity !== undefined && input.severity !== inc.severity) { set.severity = input.severity; events.push({ kind: 'severity_changed', data: { by: 'user', from: inc.severity, to: input.severity } }); }
      if (events.length === 0) return { row: inc, changed: false };
      const row = await this.bump(tx, a, inc, set, now);
      for (const e of events) {
        const ev = await appendEvent(tx, { organizationId: a.organizationId, incidentId: inc.id, kind: e.kind, actorType: 'user', actorId: a.userId, data: e.data });
        await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: e.kind === 'severity_changed' ? 'incident.severity_changed' : 'incident.updated', targetType: 'incident', targetId: inc.id, data: e.kind === 'summary_changed' ? { field: 'summary' } : e.data, ...a.audit });
        await enqueueDomainEvent(this.sender, tx, { organizationId: a.organizationId, incidentId: inc.id, eventId: ev.id, kind: e.kind, data: e.data, suppressed: isSuppressed(inc, now) });
      }
      return { row, changed: true };
    });
  }

  async transition(a: Actor, id: string, input: z.infer<typeof transitionSchema>) {
    return this.mutate(a, id, input.expected_version, async (tx, inc, now) => {
      const from = inc.status as IncidentStatus;
      const to = input.to;
      try { assertTransition(from, to); } catch {
        throw new ProblemException(409, 'invalid_transition', `cannot change status from ${from} to ${to}`, {}, { from, to, allowed: [...allowedTransitions(from)] });
      }
      let cols: Record<string, unknown>;
      if (to === 'resolved') {
        if (!input.resolution_type || !input.resolution_note || input.resolution_note.trim() === '') throw new ProblemException(422, 'resolution_required', 'resolving requires resolution_type and a non-empty resolution_note');
        cols = statusColumns(from, { to, resolvedAt: now, resolutionType: input.resolution_type, resolutionNote: input.resolution_note }, now);
      } else if (to === 'postmortem') {
        if (!input.postmortem || input.postmortem.trim() === '') throw new ProblemException(422, 'postmortem_required', 'a postmortem requires a non-empty postmortem text');
        cols = statusColumns(from, { to, postmortem: input.postmortem, postmortemAt: now }, now);
      } else cols = statusColumns(from, { to }, now);
      const reopen = from === 'resolved' && to === 'investigating';
      const row = await this.bump(tx, a, inc, cols, now, from);
      const kind: IncidentEventKind = reopen ? 'reopened' : to === 'postmortem' ? 'postmortem_saved' : 'status_changed';
      const data: Record<string, unknown> = reopen
        ? { by: 'user', from, to, previous: { resolved_at: iso(inc.resolvedAt), resolution_type: inc.resolutionType, resolution_note: inc.resolutionNote } }
        : { from, to, ...(to === 'resolved' ? { resolution_type: input.resolution_type } : {}) };
      const ev = await appendEvent(tx, { organizationId: a.organizationId, incidentId: inc.id, kind, actorType: 'user', actorId: a.userId, data });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.status_changed', targetType: 'incident', targetId: inc.id, data: { from, to, ...(reopen ? { reopened: true } : {}), ...(to === 'resolved' ? { resolution_type: input.resolution_type } : {}) }, ...a.audit });
      // Plan A1.6: 'reopened' is notifiable; 'status_changed' only when resolved; 'postmortem_saved' is timeline-only.
      await enqueueDomainEvent(this.sender, tx, { organizationId: a.organizationId, incidentId: inc.id, eventId: ev.id, kind, data, suppressed: isSuppressed(inc, now) });
      return { row, changed: true };
    });
  }

  async assign(a: Actor, id: string, input: z.infer<typeof assigneeSchema>) {
    return this.mutate(a, id, input.expected_version, async (tx, inc, now) => {
      if (input.user_id === inc.assigneeUserId) return { row: inc, changed: false };
      if (input.user_id !== null) {
        const [m] = await tx.select({ role: schema.organizationMembers.role }).from(schema.organizationMembers)
          .where(and(eq(schema.organizationMembers.organizationId, a.organizationId), eq(schema.organizationMembers.userId, input.user_id)));
        if (!m || !can(m.role as Role, 'incident.manage')) throw new ProblemException(422, 'invalid_assignee', 'the assignee must be an organization member who can manage incidents');
      }
      const row = await this.bump(tx, a, inc, { assigneeUserId: input.user_id }, now);
      const kind: IncidentEventKind = input.user_id ? 'assigned' : 'unassigned';
      const data = { assignee_user_id: input.user_id, previous_assignee_user_id: inc.assigneeUserId };
      const ev = await appendEvent(tx, { organizationId: a.organizationId, incidentId: inc.id, kind, actorType: 'user', actorId: a.userId, data });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: input.user_id ? 'incident.assigned' : 'incident.unassigned', targetType: 'incident', targetId: inc.id, data, ...a.audit });
      await enqueueDomainEvent(this.sender, tx, { organizationId: a.organizationId, incidentId: inc.id, eventId: ev.id, kind, data, suppressed: isSuppressed(inc, now) });
      return { row, changed: true };
    });
  }

  async suppress(a: Actor, id: string, input: z.infer<typeof suppressSchema>) {
    const until = new Date(input.until);
    if (Number.isNaN(until.getTime())) throw new ProblemException(400, 'validation_failed', 'request body is invalid', {}, { errors: [{ path: 'until', message: 'must be an ISO date-time' }] });
    return this.mutate(a, id, input.expected_version, async (tx, inc, now) => {
      if (until.getTime() <= now.getTime()) throw new ProblemException(422, 'invalid_suppression', 'until must be in the future');
      if (until.getTime() > now.getTime() + SUPPRESSION_MAX_S * 1000) throw new ProblemException(422, 'invalid_suppression', `until may be at most ${SUPPRESSION_MAX_S / 3600} hours ahead`);
      const row = await this.bump(tx, a, inc, { suppressedUntil: until, suppressReason: input.reason }, now);
      const data = { until: until.toISOString(), reason: input.reason };
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: inc.id, kind: 'suppressed', actorType: 'user', actorId: a.userId, data });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.suppressed', targetType: 'incident', targetId: inc.id, data, ...a.audit });
      return { row, changed: true };
    }, true);
  }

  async unsuppress(a: Actor, id: string, input: z.infer<typeof unsuppressSchema>) {
    return this.mutate(a, id, input.expected_version, async (tx, inc, now) => {
      if (!inc.suppressedUntil && !inc.suppressReason) return { row: inc, changed: false };
      const row = await this.bump(tx, a, inc, { suppressedUntil: null, suppressReason: null }, now);
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: inc.id, kind: 'unsuppressed', actorType: 'user', actorId: a.userId, data: {} });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.unsuppressed', targetType: 'incident', targetId: inc.id, data: {}, ...a.audit });
      return { row, changed: true };
    }, true);
  }

  async addComment(a: Actor, id: string, input: z.infer<typeof commentSchema>, idemKey: string | null) {
    if (!isUuid(id)) throw notFound();
    const now = this.now();
    return withTenant(this.db, a.organizationId, async (tx) => {
      await this.load(tx, a.organizationId, id);
      if (idemKey) {
        const [prior] = await tx.select().from(C).where(and(eq(C.organizationId, a.organizationId), eq(C.authorId, a.userId), eq(C.idempotencyKey, idemKey)));
        if (prior) {
          if (prior.incidentId !== id) throw new ProblemException(409, 'idempotency_key_reused', 'this Idempotency-Key was used for a different incident');
          return commentView(prior, null);
        }
      }
      const cid = uuidv7();
      const inserted = await tx.insert(C).values({ id: cid, organizationId: a.organizationId, incidentId: id, authorId: a.userId, body: input.body, idempotencyKey: idemKey, createdAt: now }).onConflictDoNothing().returning();
      if (inserted.length === 0) {
        const [prior] = await tx.select().from(C).where(and(eq(C.organizationId, a.organizationId), eq(C.authorId, a.userId), eq(C.idempotencyKey, idemKey ?? '')));
        if (!prior || prior.incidentId !== id) throw new ProblemException(409, 'idempotency_key_reused', 'this Idempotency-Key was used for a different incident');
        return commentView(prior, null);
      }
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: id, kind: 'comment_added', actorType: 'user', actorId: a.userId, data: { comment_id: cid } }); // never a copy of the body
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.comment_added', targetType: 'incident_comment', targetId: cid, data: { incident_id: id }, ...a.audit });
      return commentView(inserted[0]!, null);
    });
  }

  async editComment(a: Actor, id: string, commentId: string, input: z.infer<typeof commentSchema>) {
    if (!isUuid(id) || !isUuid(commentId)) throw notFound();
    const now = this.now();
    return withTenant(this.db, a.organizationId, async (tx) => {
      const c = await this.loadComment(tx, a.organizationId, id, commentId);
      if (c.deletedAt) throw notFound();
      if (c.authorId !== a.userId) throw new ProblemException(403, 'not_author', 'only the author can edit a comment');
      const [row] = await tx.update(C).set({ body: input.body, editedAt: now }).where(and(eq(C.organizationId, a.organizationId), eq(C.id, commentId))).returning();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'incident.comment_edited', targetType: 'incident_comment', targetId: commentId, data: { incident_id: id }, ...a.audit });
      return commentView(row!, null);
    });
  }

  async deleteComment(a: Actor, id: string, commentId: string): Promise<void> {
    if (!isUuid(id) || !isUuid(commentId)) throw notFound();
    const now = this.now();
    await withTenant(this.db, a.organizationId, async (tx) => {
      const c = await this.loadComment(tx, a.organizationId, id, commentId);
      const own = c.authorId === a.userId;
      if (!own && !can(a.role, 'incident.moderate')) throw new ProblemException(403, 'forbidden', 'your role does not allow deleting another member\'s comment (incident.moderate)');
      if (c.deletedAt) return; // already a tombstone: idempotent, nothing to write
      // The content is erased (CHECK needs a non-empty body); the row stays as a tombstone with who and when.
      await tx.update(C).set({ body: '[deleted]', deletedAt: now, deletedBy: a.userId }).where(and(eq(C.organizationId, a.organizationId), eq(C.id, commentId)));
      await appendEvent(tx, { organizationId: a.organizationId, incidentId: id, kind: 'comment_deleted', actorType: 'user', actorId: a.userId, data: { comment_id: commentId, by_moderator: !own } });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: own ? 'incident.comment_deleted' : 'incident.comment_deleted_by_moderator', targetType: 'incident_comment', targetId: commentId, data: { incident_id: id, author_id: c.authorId }, ...a.audit });
    });
  }

  // ------------------------------------------------------------------------------------------------ internals
  private async load(tx: Tx, orgId: string, id: string, lock = false): Promise<IncidentRow> {
    const q = tx.select().from(I).where(and(eq(I.organizationId, orgId), eq(I.id, id)));
    const [row] = lock ? await q.for('update') : await q;
    if (!row) throw notFound();
    return row;
  }

  private async loadComment(tx: Tx, orgId: string, incidentId: string, commentId: string) {
    const [c] = await tx.select().from(C).where(and(eq(C.organizationId, orgId), eq(C.id, commentId), eq(C.incidentId, incidentId)));
    if (!c) throw notFound(); // also a comment of another incident or tenant
    return c;
  }

  /** Runs one incident mutation: row lock, `expected_version` check (optional only where the plan allows), then the body. Returns the refreshed incident view. */
  private async mutate(a: Actor, id: string, expected: number | undefined, body: (tx: Tx, inc: IncidentRow, now: Date) => Promise<{ row: IncidentRow; changed: boolean }>, versionOptional = false) {
    if (!isUuid(id)) throw notFound();
    const now = this.now();
    return withTenant(this.db, a.organizationId, async (tx) => {
      const inc = await this.load(tx, a.organizationId, id, true);
      if (expected !== undefined && inc.version !== expected) throw versionConflict(inc.version);
      if (expected === undefined && !versionOptional) throw versionConflict(inc.version);
      const r = await body(tx, inc, now);
      return incidentView(r.row, now);
    });
  }

  /** The single UPDATE of an incident mutation: guarded by status and version, bumps `version` once. */
  private async bump(tx: Tx, a: Actor, inc: IncidentRow, cols: Record<string, unknown>, now: Date, fromStatus?: IncidentStatus): Promise<IncidentRow> {
    const rows = await tx.update(I).set({ ...cols, updatedAt: now, version: sql`${I.version} + 1` } as never)
      .where(and(eq(I.organizationId, a.organizationId), eq(I.id, inc.id), eq(I.version, inc.version), fromStatus ? eq(I.status, fromStatus) : undefined)).returning();
    if (rows.length === 0) throw versionConflict(inc.version);
    return rows[0]!;
  }
}

const isSuppressed = (inc: IncidentRow, now: Date): boolean => !!inc.suppressedUntil && inc.suppressedUntil.getTime() > now.getTime();

export function commentView(c: typeof schema.incidentComments.$inferSelect, authorName: string | null) {
  const deleted = c.deletedAt !== null;
  return {
    id: c.id, incident_id: c.incidentId, author_id: c.authorId, ...(authorName ? { author_name: authorName } : {}), body: deleted ? '' : c.body, deleted,
    created_at: iso(c.createdAt), edited_at: iso(c.editedAt), deleted_at: iso(c.deletedAt), deleted_by: c.deletedBy,
  };
}

