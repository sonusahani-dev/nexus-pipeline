import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { schema, withTenant, type TenantTx } from '@nexus/database';
import { isSeverity, severityRank, uuidv7, type Severity } from '@nexus/shared';
import { z } from 'zod';
import { JOB_QUEUES, JobHandlerRegistry, PoisonError, type JobContext, type JobHandler, type JobSender } from '../platform/index.js';
import { buildWebhookBody, type DeliveryEventType, type IncidentLabels, type WebhookBody } from './payload.js';
import { actionChannelIds } from './rule-channels.service.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const ruleNotifyPayload = z.object({ organizationId: uuid, firingId: uuid, ruleId: uuid, incidentId: uuid.nullable(), suppressed: z.boolean() });
const incidentEventPayload = z.object({ organizationId: uuid, incidentId: uuid, incidentEventId: uuid, kind: z.string().min(1).max(64), suppressed: z.boolean() });

function parse<T>(schemaDef: z.ZodType<T>, data: unknown): T {
  const r = schemaDef.safeParse(data);
  if (!r.success) throw new PoisonError('notification routing job payload is malformed');
  return r.data;
}

const C = schema.notificationChannels;
const D = schema.notificationDeliveries;

interface ChannelRoute { id: string; projectId: string | null; enabled: boolean; wipedAt: Date | null; deletedAt: Date | null; minSeverity: string; eventKinds: string[] }
const ROUTE_COLUMNS = { id: C.id, projectId: C.projectId, enabled: C.enabled, wipedAt: C.wipedAt, deletedAt: C.deletedAt, minSeverity: C.minSeverity, eventKinds: C.eventKinds };

interface DeliverySpec {
  organizationId: string;
  kind: 'incident' | 'rule_firing';
  eventType: DeliveryEventType;
  subjectType: 'incident' | 'rule_firing';
  subjectId: string;
  dedupKey: string;
  suppressed: boolean;
  channels: ChannelRoute[];
  body: (deliveryId: string) => WebhookBody;
}

export interface RoutingResult { created: number; queued: number; suppressed: number; skipped: number }

/**
 * Inserts one delivery per channel, idempotently: `UNIQUE (organization_id, channel_id, dedup_key)` + ON CONFLICT DO NOTHING, so a redelivered job
 * is a no-op and a channel selected twice (rule-attached AND routing-matched) still gets exactly one delivery. A `deliver-notification` job is
 * enqueued ONLY for rows this call inserted, in the SAME transaction. Suppressed incidents and disabled channels get a `suppressed` row (visible
 * history: "why was nothing sent"), never a send. Deleted channels are ignored. The router never decrypts anything.
 */
export async function createDeliveries(tx: TenantTx, sender: JobSender, s: DeliverySpec): Promise<RoutingResult> {
  const out: RoutingResult = { created: 0, queued: 0, suppressed: 0, skipped: 0 };
  const seen = new Set<string>();
  for (const ch of s.channels) {
    if (seen.has(ch.id)) continue;
    seen.add(ch.id);
    if (ch.deletedAt) { out.skipped++; continue; }
    const skipReason = s.suppressed ? 'suppressed' : !ch.enabled || ch.wipedAt ? 'channel_disabled' : null;
    const id = uuidv7();
    const rows = await tx.insert(D).values({
      id, organizationId: s.organizationId, channelId: ch.id, kind: s.kind, eventType: s.eventType, subjectType: s.subjectType, subjectId: s.subjectId,
      state: skipReason ? 'suppressed' : 'queued', skipReason, dedupKey: s.dedupKey, payload: s.body(id),
    }).onConflictDoNothing({ target: [D.organizationId, D.channelId, D.dedupKey] }).returning({ id: D.id });
    if (rows.length === 0) { out.skipped++; continue; }
    out.created++;
    if (skipReason) { out.suppressed++; continue; }
    await sender.send(tx, JOB_QUEUES.deliverNotification, { organizationId: s.organizationId, deliveryId: id });
    out.queued++;
  }
  return out;
}

async function loadChannels(tx: TenantTx, orgId: string, ids: string[]): Promise<ChannelRoute[]> {
  if (ids.length === 0) return [];
  return tx.select(ROUTE_COLUMNS).from(C).where(and(eq(C.organizationId, orgId), inArray(C.id, ids)));
}

async function projectOf(tx: TenantTx, orgId: string, projectId: string): Promise<{ id: string; name: string }> {
  const [p] = await tx.select({ id: schema.projects.id, name: schema.projects.name }).from(schema.projects).where(and(eq(schema.projects.organizationId, orgId), eq(schema.projects.id, projectId)));
  return p ?? { id: projectId, name: 'project' };
}

async function incidentLabels(tx: TenantTx, orgId: string, incidentId: string) {
  const I = schema.incidents;
  const [i] = await tx.select({ id: I.id, number: I.number, title: I.title, severity: I.severity, status: I.status, projectId: I.projectId, suppressedUntil: I.suppressedUntil, createdByType: I.createdByType, createdById: I.createdById })
    .from(I).where(and(eq(I.organizationId, orgId), eq(I.id, incidentId)));
  return i;
}

const isSuppressedNow = async (tx: TenantTx, until: Date | null | undefined): Promise<boolean> => {
  if (!until) return false;
  const r = await tx.execute(sql`select (${until.toISOString()}::timestamptz > now()) as s`);
  return (r.rows[0] as { s: boolean }).s === true;
};

/** Consumer of `rule-notify` (A -> B contract): rule-attached channels only; the rule's own `rule_channels` plus `actions.notify.channel_ids`. */
@Injectable()
export class RuleNotifyHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.ruleNotify;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> { await this.run(data, ctx); }

  async run(data: unknown, ctx: Pick<JobContext, 'db' | 'sender'>): Promise<RoutingResult> {
    const p = parse(ruleNotifyPayload, data);
    // The organization id of the payload is UNTRUSTED until the referenced rows are visible under that tenant's RLS context.
    return withTenant(ctx.db, p.organizationId, async (tx) => {
      const F = schema.ruleFirings; const R = schema.rules;
      const [firing] = await tx.select({ id: F.id, ruleId: F.ruleId, firedAt: F.firedAt }).from(F).where(and(eq(F.organizationId, p.organizationId), eq(F.id, p.firingId)));
      if (!firing) throw new PoisonError('rule firing not found in the payload organization');
      if (firing.ruleId !== p.ruleId.toLowerCase() && firing.ruleId !== p.ruleId) throw new PoisonError('rule firing does not belong to the rule in the payload');
      const [rule] = await tx.select({ id: R.id, name: R.name, projectId: R.projectId, actions: R.actions, deletedAt: R.deletedAt }).from(R).where(and(eq(R.organizationId, p.organizationId), eq(R.id, firing.ruleId)));
      if (!rule) throw new PoisonError('rule not found in the payload organization');
      const inc = p.incidentId ? await incidentLabels(tx, p.organizationId, p.incidentId) : undefined;
      if (p.incidentId && !inc) throw new PoisonError('incident not found in the payload organization');
      if (rule.deletedAt) return { created: 0, queued: 0, suppressed: 0, skipped: 0 };
      const linked = await tx.select({ id: schema.ruleChannels.channelId }).from(schema.ruleChannels).where(and(eq(schema.ruleChannels.organizationId, p.organizationId), eq(schema.ruleChannels.ruleId, rule.id)));
      const ids = [...new Set([...linked.map((l) => l.id), ...actionChannelIds(rule.actions)])];
      const channels = await loadChannels(tx, p.organizationId, ids);
      const project = await projectOf(tx, p.organizationId, rule.projectId);
      const suppressed = p.suppressed || (await isSuppressedNow(tx, inc?.suppressedUntil));
      const labels: IncidentLabels | undefined = inc && { id: inc.id, number: inc.number, title: inc.title, severity: inc.severity, status: inc.status };
      return createDeliveries(tx, ctx.sender, {
        organizationId: p.organizationId, kind: 'rule_firing', eventType: 'rule.fired', subjectType: 'rule_firing', subjectId: firing.id, dedupKey: `rf:${firing.id}`, suppressed, channels,
        body: (deliveryId) => buildWebhookBody({ deliveryId, type: 'rule.fired', createdAt: firing.firedAt, organizationId: p.organizationId, project, rule: { id: rule.id, name: rule.name }, ...(labels ? { incident: labels } : {}) }),
      });
    });
  }
}

/** Notification event kind (channel `event_kinds` vocabulary) for an incident timeline row, or null when that row never notifies. */
export function notificationKindOf(kind: string, data: Record<string, unknown>): { eventType: DeliveryEventType; channelKind: 'created' | 'reopened' | 'severity_raised' | 'resolved' } | null {
  if (kind === 'created') return { eventType: 'incident.created', channelKind: 'created' };
  if (kind === 'reopened') return { eventType: 'incident.reopened', channelKind: 'reopened' };
  if (kind === 'severity_changed') {
    const from = data.from; const to = data.to;
    if (isSeverity(from) && isSeverity(to) && (to === 'critical' || to === 'high') && severityRank(to) > severityRank(from)) return { eventType: 'incident.severity_raised', channelKind: 'severity_raised' };
    return null;
  }
  if (kind === 'status_changed' && data.to === 'resolved') return { eventType: 'incident.resolved', channelKind: 'resolved' };
  return null;
}

/**
 * Consumer of `incident-domain-event`: channels of the rule(s) that opened or updated the incident (rule-attached channels bypass routing filters)
 * PLUS routing-matched channels (enabled, project scope, `min_severity` <= incident severity, event kind listed). One delivery per channel.
 */
@Injectable()
export class IncidentDomainEventHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.incidentDomainEvent;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> { await this.run(data, ctx); }

  async run(data: unknown, ctx: Pick<JobContext, 'db' | 'sender'>): Promise<RoutingResult> {
    const p = parse(incidentEventPayload, data);
    return withTenant(ctx.db, p.organizationId, async (tx) => {
      const E = schema.incidentEvents; const R = schema.rules; const F = schema.ruleFirings;
      const [ev] = await tx.select({ id: E.id, incidentId: E.incidentId, kind: E.kind, data: E.data, occurredAt: E.occurredAt }).from(E).where(and(eq(E.organizationId, p.organizationId), eq(E.id, p.incidentEventId)));
      if (!ev || ev.incidentId !== p.incidentId.toLowerCase()) throw new PoisonError('incident event not found in the payload organization');
      const inc = await incidentLabels(tx, p.organizationId, ev.incidentId);
      if (!inc) throw new PoisonError('incident not found in the payload organization');
      const n = notificationKindOf(ev.kind, (ev.data ?? {}) as Record<string, unknown>);
      if (!n) return { created: 0, queued: 0, suppressed: 0, skipped: 0 };

      // Rules involved: the creating rule, every rule that fired into this incident, and the rule named on the event itself.
      const ruleIds = new Set<string>();
      if (inc.createdByType === 'rule' && inc.createdById) ruleIds.add(inc.createdById);
      const evRule = (ev.data as { rule_id?: unknown } | null)?.rule_id;
      if (typeof evRule === 'string' && /^[0-9a-f-]{36}$/i.test(evRule)) ruleIds.add(evRule.toLowerCase());
      const fired = await tx.select({ ruleId: F.ruleId }).from(F).where(and(eq(F.organizationId, p.organizationId), eq(F.incidentId, inc.id))).limit(50);
      for (const f of fired) ruleIds.add(f.ruleId);
      const rules = ruleIds.size ? await tx.select({ id: R.id, name: R.name, actions: R.actions, deletedAt: R.deletedAt }).from(R).where(and(eq(R.organizationId, p.organizationId), inArray(R.id, [...ruleIds]))) : [];
      const live = rules.filter((r) => !r.deletedAt);
      const attached = new Set<string>(actionIds(live));
      if (live.length) {
        const links = await tx.select({ id: schema.ruleChannels.channelId }).from(schema.ruleChannels).where(and(eq(schema.ruleChannels.organizationId, p.organizationId), inArray(schema.ruleChannels.ruleId, live.map((r) => r.id))));
        for (const l of links) attached.add(l.id);
      }
      // Routing-matched channels.
      const all = await tx.select(ROUTE_COLUMNS).from(C).where(and(eq(C.organizationId, p.organizationId), isNull(C.deletedAt))).limit(500);
      const incRank = severityRank(inc.severity as Severity);
      const matched = all.filter((c) => c.enabled && !c.wipedAt && (c.projectId === null || c.projectId === inc.projectId) && severityRank(c.minSeverity as Severity) <= incRank && c.eventKinds.includes(n.channelKind));
      const byId = new Map<string, ChannelRoute>();
      for (const c of all) if (attached.has(c.id)) byId.set(c.id, c);
      for (const c of matched) byId.set(c.id, c);
      const project = await projectOf(tx, p.organizationId, inc.projectId);
      const suppressed = p.suppressed || (await isSuppressedNow(tx, inc.suppressedUntil));
      const ruleLabel = live[0] && { id: live[0].id, name: live[0].name };
      return createDeliveries(tx, ctx.sender, {
        organizationId: p.organizationId, kind: 'incident', eventType: n.eventType, subjectType: 'incident', subjectId: inc.id, dedupKey: `inc:${ev.id}`, suppressed, channels: [...byId.values()],
        body: (deliveryId) => buildWebhookBody({ deliveryId, type: n.eventType, createdAt: ev.occurredAt, organizationId: p.organizationId, project, incident: { id: inc.id, number: inc.number, title: inc.title, severity: inc.severity, status: inc.status }, ...(ruleLabel ? { rule: ruleLabel } : {}) }),
      });
    });
  }
}

function actionIds(rules: Array<{ actions: unknown }>): string[] { return rules.flatMap((r) => actionChannelIds(r.actions)); }
