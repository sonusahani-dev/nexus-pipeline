import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import {
  DB_APP, JOB_QUEUES, JOB_SENDER, KEYRING, MAILER, ProblemException, channelAad, recordAudit, type AuditEntry, type JobSender, type Keyring, type Mailer,
} from '../platform/index.js';
import { NOTIFY_OPTIONS, emailAvailable, type NotifyOptions } from './config.js';
import type { CreateChannelBody, UpdateChannelBody } from './channels.schemas.js';
import { isUniqueViolation } from './http.js';
import { buildWebhookBody } from './payload.js';
import { generateSigningSecret } from './signer.js';
import { SsrfError, resolveAndValidate, type ValidatedDestination } from './ssrf.js';

const C = schema.notificationChannels;
const D = schema.notificationDeliveries;
const M = schema.channelMetadataColumns;

export interface Actor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

type MetaRow = {
  id: string; projectId: string | null; type: string; name: string; displayHint: string; minSeverity: string; eventKinds: string[]; enabled: boolean; disabledReason: string | null;
  consecutiveFailures: number; lastSuccessAt: Date | null; lastFailureAt: Date | null; createdAt: Date; updatedAt: Date; version: number; deletedAt: Date | null; wipedAt: Date | null;
};

/** The ONLY shape in which a channel leaves the service: metadata. No URL, secret, ciphertext, key id or recipient list, ever. */
export function channelView(r: MetaRow) {
  return {
    id: r.id, type: r.type, name: r.name, project_id: r.projectId, display_hint: r.displayHint, min_severity: r.minSeverity, event_kinds: r.eventKinds,
    enabled: r.enabled, disabled_reason: r.disabledReason, health: !r.enabled ? 'disabled' : r.consecutiveFailures > 0 ? 'failing' : 'healthy',
    consecutive_failures: r.consecutiveFailures, last_success_at: r.lastSuccessAt?.toISOString() ?? null, last_failure_at: r.lastFailureAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(), version: r.version,
  };
}

export const channelNotFound = () => new ProblemException(404, 'not_found', 'channel not found');
const nameTaken = () => new ProblemException(409, 'channel_name_taken', 'a channel with this name already exists');
const emailUnavailable = () => new ProblemException(409, 'email_provider_not_configured', 'email channels require a configured mail provider');

/** Masked, non-secret description of a webhook destination: host (and non-default port) only; path, query and credentials are never shown. */
export const webhookHint = (d: Pick<ValidatedDestination, 'url' | 'hostname'>): string => `${d.url.protocol}//${d.url.host}/…`;


@Injectable()
export class ChannelsService {
  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(NOTIFY_OPTIONS) private readonly opts: NotifyOptions,
    @Inject(JOB_SENDER) private readonly sender: JobSender,
    @Optional() @Inject(MAILER) private readonly mailer?: Mailer,
  ) {}

  // ----------------------------------------------------------------------------------------------------------------- reads (channel.read)

  async list(orgId: string) {
    return withTenant(this.db, orgId, async (tx) => {
      const rows = await tx.select(M).from(C).where(and(eq(C.organizationId, orgId), isNull(C.deletedAt))).orderBy(C.name, C.id).limit(200);
      return { items: rows.map(channelView) };
    });
  }

  async get(orgId: string, id: string) {
    if (!isUuid(id)) throw channelNotFound();
    return withTenant(this.db, orgId, async (tx) => channelView(await this.load(tx, orgId, id)));
  }

  /** Last N deliveries of one channel (metadata only: state, attempts, timestamps, generic error code; never the payload). */
  async deliveries(orgId: string, channelId: string, q: { limit?: string; cursor?: string }) {
    if (!isUuid(channelId)) throw channelNotFound();
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? '50', 10) || 50, 1), 100);
    if (q.cursor !== undefined && !isUuid(q.cursor)) throw new ProblemException(400, 'validation_failed', 'cursor is invalid');
    return withTenant(this.db, orgId, async (tx) => {
      await this.load(tx, orgId, channelId);
      const rows = await tx.select(schema.deliveryHistoryColumns).from(D)
        .where(and(eq(D.organizationId, orgId), eq(D.channelId, channelId), ...(q.cursor ? [lt(D.id, q.cursor)] : []))).orderBy(desc(D.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      return {
        items: page.map((r) => ({
          id: r.id, kind: r.kind, event_type: r.eventType, subject_type: r.subjectType, subject_id: r.subjectId, state: r.state, attempts: r.attempts,
          next_attempt_at: r.nextAttemptAt?.toISOString() ?? null, last_error: r.lastError, last_http_status: r.lastHttpStatus, skip_reason: r.skipReason,
          created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(), sent_at: r.sentAt?.toISOString() ?? null,
        })),
        next_cursor: rows.length > limit ? page[page.length - 1]!.id : null,
      };
    });
  }

  // ------------------------------------------------------------------------------------------------------------------ writes (channel.manage)

  async create(a: Actor, body: CreateChannelBody) {
    if (body.type === 'email' && !emailAvailable(this.mailer, this.opts)) throw emailUnavailable();
    const dest = body.type === 'webhook' ? await this.validateUrl(body.url) : undefined; // DNS happens BEFORE the transaction (no connection held during I/O)
    const id = uuidv7();
    const secret = body.type === 'webhook' ? generateSigningSecret() : undefined;
    const config = body.type === 'webhook' ? { url: dest!.url.toString() } : { recipient_user_ids: body.recipient_user_ids };
    const sealed = this.keyring.seal(JSON.stringify(config), channelAad(a.organizationId, id, body.type, 'config'));
    const sealedSecret = secret ? this.keyring.seal(secret, channelAad(a.organizationId, id, body.type, 'secret')) : undefined;
    const hint = body.type === 'webhook' ? webhookHint(dest!) : `${body.recipient_user_ids.length} recipient${body.recipient_user_ids.length === 1 ? '' : 's'}`;
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        if (body.project_id) await this.assertProject(tx, a.organizationId, body.project_id);
        if (body.type === 'email') await this.assertRecipients(tx, a.organizationId, body.recipient_user_ids);
        const [row] = await tx.insert(C).values({
          id, organizationId: a.organizationId, projectId: body.project_id ?? null, type: body.type, name: body.name,
          configEncrypted: sealed.blob, keyId: sealed.keyId, secretEncrypted: sealedSecret?.blob ?? null, secretKeyId: sealedSecret?.keyId ?? null,
          displayHint: hint, ...(body.min_severity ? { minSeverity: body.min_severity } : {}), ...(body.event_kinds ? { eventKinds: body.event_kinds } : {}), createdBy: a.userId,
        }).returning(M);
        await recordAudit(tx, {
          organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'channel.created', targetType: 'channel', targetId: id, ...a.audit,
          data: { type: body.type, name: body.name, project_id: body.project_id ?? null, min_severity: row!.minSeverity, event_kinds: row!.eventKinds, ...(body.type === 'email' ? { recipient_count: body.recipient_user_ids.length } : {}) },
        });
        return { ...channelView(row!), ...(secret ? { signing_secret: secret } : {}) }; // the signing secret is returned exactly once, here
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw nameTaken();
      throw e;
    }
  }

  async update(a: Actor, id: string, body: UpdateChannelBody) {
    if (!isUuid(id)) throw channelNotFound();
    // Pre-load only to learn the type (metadata): the URL is validated (DNS) outside the write transaction.
    const current = await withTenant(this.db, a.organizationId, (tx) => this.load(tx, a.organizationId, id));
    if (body.url !== undefined && current.type !== 'webhook') throw new ProblemException(422, 'validation_failed', 'url applies to webhook channels only', {}, { errors: [{ path: 'url', message: 'not a webhook channel' }] });
    if (body.recipient_user_ids !== undefined && current.type !== 'email') throw new ProblemException(422, 'validation_failed', 'recipient_user_ids applies to email channels only', {}, { errors: [{ path: 'recipient_user_ids', message: 'not an email channel' }] });
    const dest = body.url !== undefined ? await this.validateUrl(body.url) : undefined;
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        const [locked] = await tx.select(M).from(C).where(and(eq(C.organizationId, a.organizationId), eq(C.id, id), isNull(C.deletedAt))).for('update');
        if (!locked) throw channelNotFound();
        if (locked.wipedAt) throw new ProblemException(409, 'channel_unusable', 'this channel has been wiped and cannot be modified');
        if (body.project_id) await this.assertProject(tx, a.organizationId, body.project_id);
        const set: Partial<typeof C.$inferInsert> = {};
        const changed: string[] = [];
        if (body.name !== undefined && body.name !== locked.name) { set.name = body.name; changed.push('name'); }
        if (body.project_id !== undefined && body.project_id !== locked.projectId) { set.projectId = body.project_id; changed.push('project_id'); }
        if (body.min_severity !== undefined && body.min_severity !== locked.minSeverity) { set.minSeverity = body.min_severity; changed.push('min_severity'); }
        if (body.event_kinds !== undefined) { set.eventKinds = body.event_kinds; changed.push('event_kinds'); }
        if (dest) {
          const sealed = this.keyring.seal(JSON.stringify({ url: dest.url.toString() }), channelAad(a.organizationId, id, 'webhook', 'config'));
          set.configEncrypted = sealed.blob; set.keyId = sealed.keyId; set.displayHint = webhookHint(dest); changed.push('url');
        }
        if (body.recipient_user_ids !== undefined) {
          if (!emailAvailable(this.mailer, this.opts)) throw emailUnavailable();
          await this.assertRecipients(tx, a.organizationId, body.recipient_user_ids);
          const sealed = this.keyring.seal(JSON.stringify({ recipient_user_ids: body.recipient_user_ids }), channelAad(a.organizationId, id, 'email', 'config'));
          set.configEncrypted = sealed.blob; set.keyId = sealed.keyId; set.displayHint = `${body.recipient_user_ids.length} recipient${body.recipient_user_ids.length === 1 ? '' : 's'}`; changed.push('recipient_user_ids');
        }
        if (body.enabled !== undefined && body.enabled !== locked.enabled) {
          if (body.enabled && locked.type === 'email' && !emailAvailable(this.mailer, this.opts)) throw emailUnavailable();
          set.enabled = body.enabled;
          set.disabledReason = body.enabled ? null : 'manual';
          if (body.enabled) set.consecutiveFailures = 0; // re-enable resets the failure counter
          changed.push('enabled');
        }
        if (changed.length === 0) return channelView(locked);
        const [row] = await tx.update(C).set({ ...set, updatedAt: new Date(), version: sql`${C.version} + 1` as unknown as number }).where(and(eq(C.organizationId, a.organizationId), eq(C.id, id))).returning(M);
        await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'channel.updated', targetType: 'channel', targetId: id, ...a.audit, data: { fields: changed } });
        return channelView(row!);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw nameTaken();
      throw e;
    }
  }

  /** Soft delete: the channel is disabled, its ciphertext is wiped (secrets unusable), its rule links are removed; pending deliveries become `suppressed: channel_deleted` when their job runs. */
  async remove(a: Actor, id: string): Promise<void> {
    if (!isUuid(id)) throw channelNotFound();
    await withTenant(this.db, a.organizationId, async (tx) => {
      const now = new Date();
      const rows = await tx.update(C).set({
        deletedAt: now, wipedAt: now, enabled: false, disabledReason: 'channel_deleted', configEncrypted: null, keyId: null, secretEncrypted: null, secretKeyId: null, updatedAt: now,
        version: sql`${C.version} + 1` as unknown as number,
      }).where(and(eq(C.organizationId, a.organizationId), eq(C.id, id), isNull(C.deletedAt))).returning({ id: C.id, type: C.type, name: C.name });
      if (rows.length === 0) throw channelNotFound();
      const links = await tx.delete(schema.ruleChannels).where(and(eq(schema.ruleChannels.organizationId, a.organizationId), eq(schema.ruleChannels.channelId, id))).returning({ ruleId: schema.ruleChannels.ruleId });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'channel.deleted', targetType: 'channel', targetId: id, ...a.audit, data: { type: rows[0]!.type, name: rows[0]!.name, rule_links_removed: links.length } });
    });
  }

  /** New signing secret (shown once); the old one stops working immediately (no overlap in the MVP). */
  async rotateSecret(a: Actor, id: string) {
    if (!isUuid(id)) throw channelNotFound();
    const secret = generateSigningSecret();
    const sealed = this.keyring.seal(secret, channelAad(a.organizationId, id, 'webhook', 'secret'));
    return withTenant(this.db, a.organizationId, async (tx) => {
      const [locked] = await tx.select(M).from(C).where(and(eq(C.organizationId, a.organizationId), eq(C.id, id), isNull(C.deletedAt))).for('update');
      if (!locked) throw channelNotFound();
      if (locked.type !== 'webhook') throw new ProblemException(409, 'not_a_webhook', 'only webhook channels have a signing secret');
      if (locked.wipedAt) throw new ProblemException(409, 'channel_unusable', 'this channel has been wiped and cannot be modified');
      const [row] = await tx.update(C).set({ secretEncrypted: sealed.blob, secretKeyId: sealed.keyId, updatedAt: new Date(), version: sql`${C.version} + 1` as unknown as number })
        .where(and(eq(C.organizationId, a.organizationId), eq(C.id, id))).returning(M);
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'channel.secret_rotated', targetType: 'channel', targetId: id, ...a.audit, data: {} });
      return { ...channelView(row!), signing_secret: secret };
    });
  }

  /** Test send through the SAME pipeline as real deliveries: a `test` delivery row plus a `deliver-notification` job in one transaction. 5 per channel per 10 minutes. */
  async test(a: Actor, id: string): Promise<{ delivery_id: string }> {
    if (!isUuid(id)) throw channelNotFound();
    return withTenant(this.db, a.organizationId, async (tx) => {
      const [ch] = await tx.select(M).from(C).where(and(eq(C.organizationId, a.organizationId), eq(C.id, id), isNull(C.deletedAt))).for('update'); // serialises concurrent tests of one channel
      if (!ch) throw channelNotFound();
      if (ch.type === 'email' && !emailAvailable(this.mailer, this.opts)) throw emailUnavailable();
      if (!ch.enabled || ch.wipedAt) throw new ProblemException(409, 'channel_disabled', 'enable the channel before sending a test');
      const t = this.opts.tuning;
      const recent = await tx.select({ n: sql<number>`count(*)::int` }).from(D)
        .where(and(eq(D.organizationId, a.organizationId), eq(D.channelId, id), eq(D.kind, 'test'), sql`${D.createdAt} > now() - make_interval(secs => ${t.testSendWindowSec})`));
      if ((recent[0]?.n ?? 0) >= t.testSendsPerWindow) throw new ProblemException(429, 'test_rate_limited', `at most ${t.testSendsPerWindow} test sends per channel per ${Math.round(t.testSendWindowSec / 60)} minutes`, { 'retry-after': '60' });
      const deliveryId = uuidv7();
      const body = buildWebhookBody({ deliveryId, type: 'test', createdAt: new Date(), organizationId: a.organizationId, test: true });
      await tx.insert(D).values({ id: deliveryId, organizationId: a.organizationId, channelId: id, kind: 'test', eventType: 'test', state: 'queued', dedupKey: `test:${deliveryId}`, payload: body });
      await this.sender.send(tx, JOB_QUEUES.deliverNotification, { organizationId: a.organizationId, deliveryId });
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'channel.tested', targetType: 'channel', targetId: id, ...a.audit, data: { delivery_id: deliveryId } });
      return { delivery_id: deliveryId };
    });
  }

  // ------------------------------------------------------------------------------------------------------------------------------ helpers

  private async load(tx: TenantTx, orgId: string, id: string): Promise<MetaRow> {
    const [row] = await tx.select(M).from(C).where(and(eq(C.organizationId, orgId), eq(C.id, id), isNull(C.deletedAt)));
    if (!row) throw channelNotFound();
    return row;
  }

  private async validateUrl(raw: string): Promise<ValidatedDestination> {
    try {
      return await resolveAndValidate(raw, this.opts.url, this.opts.resolver);
    } catch (e) {
      const code = e instanceof SsrfError ? e.code : 'invalid_url';
      const message = code === 'dns_failed' ? 'the host could not be resolved' : 'the url must be a public https address (no credentials, internal hosts or private networks)';
      throw new ProblemException(422, 'invalid_webhook_url', message, {}, { errors: [{ path: 'url', message }] });
    }
  }

  private async assertProject(tx: TenantTx, orgId: string, projectId: string): Promise<void> {
    const r = await tx.select({ id: schema.projects.id }).from(schema.projects).where(and(eq(schema.projects.organizationId, orgId), eq(schema.projects.id, projectId))).limit(1);
    if (r.length === 0) throw new ProblemException(404, 'not_found', 'project not found');
  }

  /** Every id must be a verified, enabled MEMBER of this organization (checked through the definer function that only answers for the caller's tenant). */
  private async assertRecipients(tx: TenantTx, orgId: string, ids: string[]): Promise<void> {
    const list = sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);
    const r = await tx.execute(sql`select user_id from public.channel_recipient_emails(${orgId}::uuid, ARRAY[${list}]::uuid[])`);
    if (r.rows.length !== ids.length) throw new ProblemException(422, 'invalid_recipients', 'every recipient must be a verified member of this organization', {}, { errors: [{ path: 'recipient_user_ids', message: 'one or more recipients are not verified organization members' }] });
  }
}

