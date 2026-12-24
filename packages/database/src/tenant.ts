import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
export type TenantTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Raised BEFORE any SQL runs when the organization id is not a UUID (it would otherwise fail with 22P02). */
export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export interface PoolOptions {
  max?: number;
  applicationName?: string;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}

/** One pool per ROLE (the roles are the isolation boundary). Timeouts per ADR-002 so one bad query cannot starve others. */
export function createPool(connectionString: string, opts: PoolOptions = {}): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'nexus',
    statement_timeout: opts.statementTimeoutMs ?? 30_000,
    lock_timeout: opts.lockTimeoutMs ?? 10_000,
    idle_in_transaction_session_timeout: opts.idleInTransactionTimeoutMs ?? 60_000,
  });
}

export const makeDb = (pool: pg.Pool): Db => drizzle(pool, { schema });

/**
 * ADR-003: every tenant-scoped statement runs inside a transaction whose FIRST statement is
 * `select set_config('app.org_id', $1, true)` (transaction-local: safe under connection pooling, parameter-safe).
 * The organization id must come from verified membership, the ingestion credential or the job payload: never a request body.
 * Phase 2: `opts.userId` additionally sets `app.user_id` (also transaction-local) for user-context RLS policies; it must come from
 * a validated session.
 */
export async function withTenant<T>(db: Db, organizationId: string, fn: (tx: TenantTx) => Promise<T>, opts: { userId?: string } = {}): Promise<T> {
  if (!isUuid(organizationId)) throw new TenantContextError('organization id must be a UUID');
  if (opts.userId !== undefined && !isUuid(opts.userId)) throw new TenantContextError('user id must be a UUID');
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${organizationId}, true)`);
    if (opts.userId) await tx.execute(sql`select set_config('app.user_id', ${opts.userId}, true)`);
    return fn(tx);
  });
}

/**
 * User context WITHOUT a tenant (e.g. "list my organizations"): sets only `app.user_id`. RLS then exposes just the user's own
 * membership rows and the organizations they belong to (read-only); no tenant data is reachable.
 */
export async function withUser<T>(db: Db, userId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  if (!isUuid(userId)) throw new TenantContextError('user id must be a UUID');
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}
