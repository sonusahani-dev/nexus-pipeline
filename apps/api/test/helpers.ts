import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createPool, loadEnv, makeDb, requireEnv, schema, withTenant, type Db } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { CLOCK, DB_APP, INGEST_QUEUE, type Clock } from '../src/modules/platform/tokens.js';
import type { IngestQueue } from '../src/modules/platform/queue.js';
import { seedTenant, type SeededTenant } from '../src/modules/catalog/seed.js';
import { sql } from 'drizzle-orm';

loadEnv();

export const pools = {
  owner: createPool(requireEnv('DATABASE_URL_OWNER'), { max: 3 }),
  worker: createPool(requireEnv('DATABASE_URL_WORKER'), { max: 3 }),
};
export const dbs = { owner: makeDb(pools.owner), worker: makeDb(pools.worker) };

export interface BootOptions { queue?: IngestQueue; db?: Db; clock?: Clock }
export interface Booted { app: INestApplication; url: string; close: () => Promise<void> }

export async function bootApp(o: BootOptions = {}): Promise<Booted> {
  let b = Test.createTestingModule({ imports: [AppModule] });
  if (o.queue) b = b.overrideProvider(INGEST_QUEUE).useValue(o.queue);
  if (o.db) b = b.overrideProvider(DB_APP).useValue(o.db);
  if (o.clock) b = b.overrideProvider(CLOCK).useValue(o.clock);
  const mod = await b.compile();
  const app = mod.createNestApplication({ bodyParser: false, logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return { app, url: `http://127.0.0.1:${port}`, close: () => app.close() };
}

export { seedTenant };
export type { SeededTenant };

export const tenant = (name = 't', environment: 'production' | 'staging' | 'development' = 'production') => seedTenant(dbs.owner, { name, environment });

export function event(over: Record<string, unknown> = {}, payloadOver: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    event_id: uuidv7(),
    event_type: 'exception',
    occurred_at: new Date().toISOString(),
    service: { name: 'payment-api', version: '1.4.2' },
    release: 'v1.4.2',
    severity: 'error',
    payload: { type: 'DatabaseConnectionTimeout', message: 'Database connection timeout after 5000ms', handled: false, stacktrace: { frames: [{ function: 'Pool.acquire', filename: 'src/db/pool.ts', lineno: 88, colno: 13, in_app: true }] }, ...payloadOver },
    attributes: { endpoint: '/api/payments' },
    sdk: { name: 'test', version: '0' },
    ...over,
  };
}

export interface PostOptions { key?: string; body?: unknown; raw?: Buffer | string; headers?: Record<string, string>; gzip?: boolean; idempotencyKey?: string | null }

export async function post(url: string, opts: PostOptions = {}): Promise<{ status: number; headers: Headers; json: any }> {
  const body = opts.raw ?? JSON.stringify(opts.body ?? { schema_version: 1, events: [] });
  const payload = opts.gzip ? gzipSync(typeof body === 'string' ? Buffer.from(body) : body) : body;
  const res = await fetch(`${url}/api/v1/ingest/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}),
      ...(opts.idempotencyKey === null ? {} : { 'idempotency-key': opts.idempotencyKey ?? randomBytes(8).toString('hex') + '-idem' }),
      ...opts.headers,
    },
    body: payload as never,
  });
  const text = await res.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}

/** Inbox rows for a tenant, read as the WORKER role under tenant context (never as owner). */
export async function inboxRows(orgId: string) {
  return withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.ingestRequests));
}
export async function idempotencyRows(orgId: string) {
  return withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.ingestIdempotency));
}
export async function jobsFor(requestId: string) {
  const r = await pools.owner.query(`SELECT id, name, state, data FROM pgboss.job WHERE name = 'process-ingest-request' AND data->>'requestId' = $1`, [requestId]);
  return r.rows as Array<{ id: string; name: string; state: string; data: { requestId: string; organizationId: string; receivedAt: string } }>;
}
export { sql };

// ---------------------------------------------------------------- Phase 2: users, sessions, memberships ----------------------
import { newOpaqueToken, hashToken, csrfFor, DEV_SESSION_SECRET } from '../src/modules/platform/index.js';
import type { Role } from '@nexus/shared';

export interface TestUser { id: string; email: string; password: string }
export interface TestSession { token: string; cookie: string; csrf: string; sessionId: string }

/** Inserts a user directly (owner pool) so tests need no mail flow. For login tests pass `passwordHash` from identity/password.ts. */
export async function createUser(opts: { email?: string; verified?: boolean; name?: string; passwordHash?: string | null; password?: string } = {}): Promise<TestUser> {
  const id = uuidv7();
  const email = (opts.email ?? `u-${id.slice(-12)}@example.test`).toLowerCase();
  await pools.owner.query('INSERT INTO users (id, email, email_verified_at, password_hash, name) VALUES ($1,$2,$3,$4,$5)', [id, email, opts.verified === false ? null : new Date(), opts.passwordHash ?? null, opts.name ?? 'Test User']);
  return { id, email, password: opts.password ?? '' };
}

/** Inserts a live session row and returns the cookie + CSRF value a browser would hold. `cookieName` must match the API (development: nexus_session). */
export async function createSession(userId: string, o: { cookieName?: string; idleMs?: number; absoluteMs?: number; secret?: string } = {}): Promise<TestSession> {
  const token = newOpaqueToken();
  const id = uuidv7();
  const now = Date.now();
  await pools.owner.query('INSERT INTO user_sessions (id, user_id, token_hash, idle_expires_at, expires_at) VALUES ($1,$2,$3,$4,$5)', [id, userId, hashToken(token), new Date(now + (o.idleMs ?? 12 * 3600_000)), new Date(now + (o.absoluteMs ?? 14 * 86400_000))]);
  return { token, sessionId: id, cookie: `${o.cookieName ?? 'nexus_session'}=${token}`, csrf: csrfFor(o.secret ?? DEV_SESSION_SECRET, token) };
}

export async function addMember(organizationId: string, userId: string, role: Role): Promise<void> {
  // FORCE RLS applies to the owner role too: the insert needs the tenant context.
  await withTenant(dbs.owner, organizationId, (tx) => tx.insert(schema.organizationMembers).values({ id: uuidv7(), organizationId, userId, role }));
}

/** A verified user with a live session who is a member of `organizationId` with `role`. */
export async function actorIn(organizationId: string, role: Role): Promise<TestUser & { session: TestSession }> {
  const u = await createUser();
  await addMember(organizationId, u.id, role);
  return { ...u, session: await createSession(u.id) };
}

export interface ApiOptions { session?: TestSession; body?: unknown; headers?: Record<string, string>; csrf?: boolean | string; origin?: string }
/** Authenticated JSON call against the product API. State-changing methods attach the CSRF header by default (`csrf:false` tests its absence). */
export async function api(base: string, method: string, path: string, o: ApiOptions = {}): Promise<{ status: number; headers: Headers; json: any }> {
  const unsafe = method !== 'GET' && method !== 'HEAD';
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(o.session ? { cookie: o.session.cookie } : {}),
      ...(o.session && unsafe && o.csrf !== false ? { 'x-nexus-csrf': typeof o.csrf === 'string' ? o.csrf : o.session.csrf } : {}),
      ...(o.origin ? { origin: o.origin } : {}),
      ...o.headers,
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}
