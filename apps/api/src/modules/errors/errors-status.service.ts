import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import { DB_APP, ProblemException, recordAudit, type AuditEntry } from '../platform/index.js';
import { toGroupView, type ErrorGroupView } from './errors-read.service.js';

export const STATUSES = ['resolved', 'unresolved', 'ignored'] as const;
export type GroupStatus = (typeof STATUSES)[number];

/** Strict body (unknown fields rejected). `resolved_in_release` only with `resolved`, `ignored_until` only with `ignored` (future instant). */
export const statusBodySchema = z.strictObject({
  status: z.enum(STATUSES),
  resolved_in_release: z.string().trim().min(1).max(200).optional(),
  ignored_until: z.iso.datetime({ offset: true }).optional(),
});
export type StatusBody = z.infer<typeof statusBodySchema>;

export interface StatusActor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
const invalid = (message: string) => new ProblemException(400, 'validation_failed', message);

/**
 * Error group status changes (plan A2.3, permission `incident.manage`, owner decision Q2). Runs in ONE tenant transaction taken from the
 * validated membership: row lock (serialises against the ingest worker's regression flip), transition check, UPDATE of exactly the
 * lifecycle columns nexus_app may write, audit row. A group of another tenant is invisible under RLS and therefore 404.
 */
@Injectable()
export class ErrorStatusService {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  async change(actor: StatusActor, groupId: string, body: StatusBody, now: Date = new Date()): Promise<{ group: ErrorGroupView }> {
    if (!isUuid(groupId)) throw notFound();
    if (body.resolved_in_release !== undefined && body.status !== 'resolved') throw invalid('resolved_in_release is only valid with status resolved');
    if (body.ignored_until !== undefined) {
      if (body.status !== 'ignored') throw invalid('ignored_until is only valid with status ignored');
      if (Date.parse(body.ignored_until) <= now.getTime()) throw invalid('ignored_until must be in the future');
    }
    return withTenant(this.db, actor.organizationId, async (tx) => {
      const g = schema.errorGroups;
      const org = await tx.select({ id: schema.organizations.id }).from(schema.organizations).where(and(eq(schema.organizations.id, actor.organizationId), sql`${schema.organizations.deletedAt} is null`));
      if (org.length === 0) throw notFound();
      const [cur] = await tx.select().from(g).where(eq(g.id, groupId)).for('update');
      if (!cur) throw notFound();
      const from = cur.status;
      if (from === 'ignored' && body.status === 'resolved') throw new ProblemException(409, 'invalid_group_transition', 'an ignored group must be reopened (unresolved) before it can be resolved');
      const set = body.status === 'resolved'
        ? { status: 'resolved', resolvedAt: sql`now()`, resolvedBy: actor.userId, resolvedInRelease: body.resolved_in_release ?? null, ignoredUntil: null }
        : body.status === 'unresolved'
          ? { status: 'unresolved', regressed: false, resolvedAt: null, resolvedBy: null, resolvedInRelease: null, ignoredUntil: null }
          : { status: 'ignored', resolvedAt: null, resolvedBy: null, resolvedInRelease: null, ignoredUntil: body.ignored_until ? new Date(body.ignored_until) : null };
      const [updated] = await tx.update(g).set(set).where(eq(g.id, groupId)).returning();
      await recordAudit(tx, {
        organizationId: actor.organizationId, actorType: 'user', actorId: actor.userId, action: 'error_group.status_changed', targetType: 'error_group', targetId: groupId,
        data: { from, to: body.status, ...(body.resolved_in_release !== undefined ? { resolved_in_release: body.resolved_in_release } : {}), ...(body.ignored_until !== undefined ? { ignored_until: body.ignored_until } : {}) },
        ...actor.audit,
      });
      const [names] = await tx.select({ service: schema.services.name, environment: schema.environments.name }).from(schema.services)
        .innerJoin(schema.environments, and(eq(schema.environments.organizationId, schema.services.organizationId), eq(schema.environments.id, updated!.environmentId)))
        .where(eq(schema.services.id, updated!.serviceId));
      return { group: toGroupView(updated!, names?.service ?? '', names?.environment ?? '') };
    });
  }
}
