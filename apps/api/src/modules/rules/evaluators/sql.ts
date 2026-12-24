import { sql } from 'drizzle-orm';
import type { TenantTx } from '@nexus/database';

/** Evaluator statements are bounded: a slow window scan is cancelled instead of holding a pool connection (transaction-local). */
export const EVALUATOR_STATEMENT_TIMEOUT_MS = 5000;
export async function applyEvaluatorTimeout(tx: TenantTx): Promise<void> {
  await tx.execute(sql`select set_config('statement_timeout', ${String(EVALUATOR_STATEMENT_TIMEOUT_MS)}, true)`);
}
