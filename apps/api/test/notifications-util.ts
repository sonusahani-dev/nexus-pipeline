// Shared fixtures of the notifications test files (task 3.13; not a test file). Seeding goes through the OWNER pool under tenant context (FORCE RLS applies to it too);
// handlers run as nexus_worker; the HTTP API under test runs as nexus_app. Tenants are unique per test (rig()); no row of another test is touched.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { DEFAULT_TUNING, type DeliveryTuning, type NotifyOptions } from '../src/modules/notifications/config.js';
import { DeliverNotificationHandler } from '../src/modules/notifications/deliver.handler.js';
import { IncidentDomainEventHandler, RuleNotifyHandler } from '../src/modules/notifications/routing.js';
import { JobHandlerRegistry, channelAad, loadKeyring, type Keyring, type Mailer } from '../src/modules/platform/index.js';
import { generateSigningSecret } from '../src/modules/notifications/signer.js';
import { dbs, pools } from './helpers.js';
import { addFiring, addRule, rig, seedIncident, startSender, type Rig } from './incidents-support.js';

export { addFiring, addRule, rig, seedIncident, startSender, type Rig };

export const keyring: Keyring = loadKeyring({ NEXUS_ENCRYPTION_KEYS: `t1:${randomBytes(32).toString('base64')}` } as NodeJS.ProcessEnv, 'test');

export const FAST_TUNING: DeliveryTuning = { ...DEFAULT_TUNING, delaysSec: [1, 1, 1, 1, 1, 1], jitter: 0, random: () => 0.5, rateLimitRescheduleSec: 1 };

const toLocal = async () => [{ address: '127.0.0.1', family: 4 }];
export const testOptions = (over: Partial<NotifyOptions> = {}): NotifyOptions => ({
  url: { allowInsecureHttp: true, nodeEnv: 'test', testAllowAddress: (a) => a === '127.0.0.1' },
  resolver: toLocal,
  tuning: FAST_TUNING,
  requireRealMailer: false,
  totalTimeoutMs: 3000,
  connectTimeoutMs: 3000,
  ...over,
});

export interface Handlers { notify: RuleNotifyHandler; domain: IncidentDomainEventHandler; deliver: DeliverNotificationHandler }
export function handlers(o: { options?: NotifyOptions; mailer?: Mailer; keyring?: Keyring } = {}): Handlers {
  const reg = new JobHandlerRegistry();
  return { notify: new RuleNotifyHandler(reg), domain: new IncidentDomainEventHandler(reg), deliver: new DeliverNotificationHandler(reg, o.keyring ?? keyring, o.options ?? testOptions(), o.mailer) };
}

export interface SeedChannel {
  type?: 'webhook' | 'email';
  url?: string;
  recipients?: string[];
  secret?: string;
  projectId?: string | null;
  minSeverity?: string;
  eventKinds?: string[];
  enabled?: boolean;
  name?: string;
  keyring?: Keyring;
}
export async function seedChannel(orgId: string, o: SeedChannel = {}): Promise<{ id: string; secret?: string }> {
  const id = uuidv7();
  const type = o.type ?? 'webhook';
  const ring = o.keyring ?? keyring;
  const cfg = ring.seal(JSON.stringify(type === 'webhook' ? { url: o.url ?? 'https://hooks.example.test/h' } : { recipient_user_ids: o.recipients ?? [] }), channelAad(orgId, id, type, 'config'));
  const secret = type === 'webhook' ? (o.secret ?? generateSigningSecret()) : undefined;
  const sec = secret ? ring.seal(secret, channelAad(orgId, id, type, 'secret')) : undefined;
  await withTenant(dbs.owner, orgId, (tx) => tx.insert(schema.notificationChannels).values({
    id, organizationId: orgId, projectId: o.projectId ?? null, type, name: o.name ?? `ch-${id.slice(-8)}`, configEncrypted: cfg.blob, keyId: cfg.keyId, secretEncrypted: sec?.blob ?? null, secretKeyId: sec?.keyId ?? null,
    displayHint: type === 'webhook' ? 'hooks.example.test/…' : `${(o.recipients ?? []).length} recipients`, minSeverity: o.minSeverity ?? 'high', eventKinds: o.eventKinds ?? ['created', 'reopened', 'severity_raised'], enabled: o.enabled ?? true,
  }));
  return { id, ...(secret ? { secret } : {}) };
}

export const linkRule = (orgId: string, ruleId: string, channelId: string) =>
  withTenant(dbs.owner, orgId, (tx) => tx.insert(schema.ruleChannels).values({ organizationId: orgId, ruleId, channelId }));

export async function addIncidentEvent(orgId: string, incidentId: string, kind: string, data: Record<string, unknown> = {}): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, orgId, (tx) => tx.insert(schema.incidentEvents).values({ id, organizationId: orgId, incidentId, actorType: 'system', kind, data }));
  return id;
}

export const deliveriesOf = (orgId: string, channelId?: string) =>
  withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.notificationDeliveries).where(channelId ? eq(schema.notificationDeliveries.channelId, channelId) : eq(schema.notificationDeliveries.organizationId, orgId)).orderBy(schema.notificationDeliveries.id));
export const deliveryOf = async (orgId: string, id: string) => (await withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.notificationDeliveries).where(eq(schema.notificationDeliveries.id, id))))[0]!;
export const channelOf = async (orgId: string, id: string) => (await withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.notificationChannels).where(eq(schema.notificationChannels.id, id))))[0]!;

/** Makes a delivery due NOW (a retrying row waits for its `next_attempt_at`; tests fast-forward it). Owner fixture. */
export const makeDue = (orgId: string, deliveryId: string) =>
  withTenant(dbs.owner, orgId, (tx) => tx.execute(sql`UPDATE notification_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = ${deliveryId}`));

export interface JobInfo { state: string; start_after: Date; data: Record<string, unknown> }
export async function deliverJobs(orgId: string, deliveryId?: string): Promise<JobInfo[]> {
  const r = await pools.owner.query<JobInfo>(`SELECT state, start_after, data FROM pgboss.job WHERE name = 'deliver-notification' AND data->>'organizationId' = $1 ${deliveryId ? "AND data->>'deliveryId' = $2" : ''} ORDER BY created_on, id`, deliveryId ? [orgId, deliveryId] : [orgId]);
  return r.rows;
}

export interface Received { headers: http.IncomingHttpHeaders; body: string }
/** Local http receiver. `respond(n, hit)` decides the answer of the n-th request (1-based). */
export async function localReceiver(respond: (n: number, hit: Received) => { status: number; headers?: Record<string, string>; body?: string; delayMs?: number } = () => ({ status: 200 })) {
  const hits: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const hit = { headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      hits.push(hit);
      const a = respond(hits.length, hit);
      setTimeout(() => { res.statusCode = a.status; for (const [k, v] of Object.entries(a.headers ?? {})) res.setHeader(k, v); res.end(a.body ?? ''); }, a.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { hits, port, url: `http://hooks.example.test:${port}/hook`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
