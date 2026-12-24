import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { DB_APP, ProblemException, recordAudit } from '../platform/index.js';
import type { Actor } from './channels.service.js';

const R = schema.rules;
const C = schema.notificationChannels;
const RC = schema.ruleChannels;

const ruleNotFound = () => new ProblemException(404, 'not_found', 'rule not found');
const channelNotFound = () => new ProblemException(404, 'not_found', 'channel not found');

/** Channel ids named in a rule's `actions.notify.channel_ids` (validated by the rules module at write time through the CHANNEL_EXISTENCE port). */
export function actionChannelIds(actions: unknown): string[] {
  const n = (actions as { notify?: { channel_ids?: unknown } } | null)?.notify?.channel_ids;
  return Array.isArray(n) ? n.filter((x): x is string => typeof x === 'string' && isUuid(x)) : [];
}

/**
 * Rule <-> channel links (plan B3.3; owner decisions Q3 and Q7). GET returns channel IDS ONLY (no name, type, URL, recipient). PUT requires
 * `channel.manage` only and replaces the `rule_channels` set; it never touches the rule row itself.
 */
@Injectable()
export class RuleChannelsService {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  /** What will actually be notified for this rule: its `rule_channels` rows plus the live channels named in `actions.notify.channel_ids`. */
  async get(orgId: string, ruleId: string): Promise<{ channel_ids: string[] }> {
    if (!isUuid(ruleId)) throw ruleNotFound();
    return withTenant(this.db, orgId, async (tx) => {
      const rule = await this.loadRule(tx, orgId, ruleId);
      const linked = await tx.select({ id: RC.channelId }).from(RC).where(and(eq(RC.organizationId, orgId), eq(RC.ruleId, ruleId)));
      const named = actionChannelIds(rule.actions);
      const live = named.length ? await tx.select({ id: C.id }).from(C).where(and(eq(C.organizationId, orgId), inArray(C.id, named), isNull(C.deletedAt))) : [];
      return { channel_ids: [...new Set([...linked.map((r) => r.id), ...live.map((r) => r.id)])].sort() };
    });
  }

  async put(a: Actor, ruleId: string, channelIds: string[]): Promise<{ channel_ids: string[] }> {
    if (!isUuid(ruleId)) throw ruleNotFound();
    return withTenant(this.db, a.organizationId, async (tx) => {
      await this.loadRule(tx, a.organizationId, ruleId);
      if (channelIds.length) {
        // Foreign (other tenant), deleted and unknown ids are indistinguishable: all 404 (RLS hides other tenants' rows).
        const found = await tx.select({ id: C.id }).from(C).where(and(eq(C.organizationId, a.organizationId), inArray(C.id, channelIds), isNull(C.deletedAt)));
        if (found.length !== channelIds.length) throw channelNotFound();
      }
      const before = await tx.select({ id: RC.channelId }).from(RC).where(and(eq(RC.organizationId, a.organizationId), eq(RC.ruleId, ruleId)));
      const prev = new Set(before.map((r) => r.id));
      await tx.delete(RC).where(and(eq(RC.organizationId, a.organizationId), eq(RC.ruleId, ruleId)));
      if (channelIds.length) await tx.insert(RC).values(channelIds.map((channelId) => ({ organizationId: a.organizationId, ruleId, channelId })));
      await recordAudit(tx, {
        organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'rule.channels_updated', targetType: 'rule', targetId: ruleId, ...a.audit,
        data: { channel_ids: channelIds, added: channelIds.filter((i) => !prev.has(i)).length, removed: [...prev].filter((i) => !channelIds.includes(i)).length },
      });
      return { channel_ids: [...channelIds].sort() };
    });
  }

  private async loadRule(tx: TenantTx, orgId: string, ruleId: string): Promise<{ id: string; actions: unknown }> {
    const [rule] = await tx.select({ id: R.id, actions: R.actions }).from(R).where(and(eq(R.organizationId, orgId), eq(R.id, ruleId), isNull(R.deletedAt)));
    if (!rule) throw ruleNotFound();
    return rule;
  }
}
