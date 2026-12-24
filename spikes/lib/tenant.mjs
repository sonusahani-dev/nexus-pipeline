// Spike implementation of the ADR-003 helpers on top of Drizzle (node-postgres driver).
// withTenant: first statement of the transaction is set_config('app.org_id', $1, true).
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';

export function makeDb(pool) {
  return drizzle(pool);
}

export async function withTenant(db, orgId, fn) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}

export async function withUser(db, userId, fn) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}

export async function withTenantAndUser(db, orgId, userId, fn) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}
