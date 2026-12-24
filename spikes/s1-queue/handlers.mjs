// Idempotent ingest handler used by both the pg-boss and custom-inbox spikes (spike code).
import { sql } from 'drizzle-orm';
import { withTenant } from './common.mjs';

export class PoisonError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PoisonError';
  }
}

/**
 * Idempotent processing of one accepted request (ADR-004 3.2):
 * returns 'noop' if already processed, else inserts typed rows with ON CONFLICT DO NOTHING and sets processed_at.
 * hooks.beforeCommit runs inside the transaction (simulate crash before commit); caller may crash after return.
 */
export async function processRequest(db, { requestId, organizationId }, hooks = {}) {
  return withTenant(db, organizationId, async (tx) => {
    const r = await tx.execute(sql`select processed_at, payload from ingest_requests where id = ${requestId}`);
    if (r.rows.length === 0) throw new PoisonError('request not visible under tenant context (tenant mismatch or missing)');
    if (r.rows[0].processed_at) return 'noop';
    const n = r.rows[0].payload.n ?? 3;
    for (let i = 0; i < n; i++) {
      await tx.execute(sql`insert into events (id, organization_id, request_id, seq) values (gen_random_uuid(), ${organizationId}, ${requestId}, ${i}) on conflict (organization_id, request_id, seq) do nothing`);
    }
    await hooks.beforeCommit?.();
    await tx.execute(sql`update ingest_requests set processed_at = now(), attempts = attempts + 1 where id = ${requestId}`);
    return 'processed';
  });
}

export async function countEvents(db, organizationId, requestId) {
  return withTenant(db, organizationId, async (tx) => {
    const r = await tx.execute(sql`select count(*)::int as n from events where request_id = ${requestId}`);
    return r.rows[0].n;
  });
}
