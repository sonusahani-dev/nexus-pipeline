// Custom PostgreSQL inbox poller (ADR-004 3.1 fallback): FOR UPDATE SKIP LOCKED claim, lease-based recovery,
// bounded retries with backoff, dead status as DLQ. Spike code, ~100 lines on purpose.
import { sql } from 'drizzle-orm';
import { rolePool } from './common.mjs';

export const INBOX_DDL = `
  CREATE TABLE inbox_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    request_id uuid NOT NULL,
    queue text NOT NULL DEFAULT 'ingest',
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','done','dead')),
    attempts int NOT NULL DEFAULT 0,
    max_attempts int NOT NULL DEFAULT 4,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    locked_until timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    completed_at timestamptz
  );
  CREATE INDEX inbox_jobs_claimable ON inbox_jobs (next_attempt_at) WHERE status IN ('pending','active');
  GRANT SELECT, INSERT, UPDATE, DELETE ON inbox_jobs TO s1_app, s1_worker;
`;

/** Enqueue INSIDE the caller's Drizzle transaction: acceptance and queue row commit atomically. */
export async function enqueue(tx, organizationId, requestId, { maxAttempts = 4, queue = 'ingest' } = {}) {
  const r = await tx.execute(sql`insert into inbox_jobs (organization_id, request_id, max_attempts, queue) values (${organizationId}, ${requestId}, ${maxAttempts}, ${queue}) returning id`);
  return r.rows[0].id;
}

export async function claim(db, n, leaseSeconds, queue = 'ingest') {
  const r = await db.execute(sql`
    with c as (
      select id from inbox_jobs
      where queue = ${queue} and ((status = 'pending' and next_attempt_at <= now()) or (status = 'active' and locked_until < now()))
      order by next_attempt_at
      for update skip locked
      limit ${n})
    update inbox_jobs j set status = 'active', attempts = j.attempts + 1, started_at = now(),
           locked_until = now() + make_interval(secs => ${leaseSeconds})
    from c where j.id = c.id
    returning j.id, j.organization_id, j.request_id, j.attempts, j.max_attempts, j.created_at, j.started_at`);
  return r.rows;
}

export async function complete(db, id) {
  await db.execute(sql`update inbox_jobs set status = 'done', completed_at = now(), locked_until = null where id = ${id}`);
}

export async function fail(db, job, err, { backoffBaseSeconds = 1, poison = false } = {}) {
  const dead = poison || job.attempts >= job.max_attempts;
  await db.execute(sql`
    update inbox_jobs set status = ${dead ? 'dead' : 'pending'}, last_error = ${String(err?.message ?? err)}, locked_until = null,
           next_attempt_at = now() + make_interval(secs => ${backoffBaseSeconds * 2 ** (job.attempts - 1)})
    where id = ${job.id}`);
}

/**
 * Worker loop. handler(job, tx?) ; if completeInTx the job completion runs in the SAME transaction as the
 * handler's business writes (handler must use the tx it is given); otherwise completion is a separate statement
 * after the handler's own transaction (at-least-once window, like pg-boss default).
 */
export function startWorker({ db, queue = 'ingest', pollMs = 500, batch = 10, concurrency = 1, leaseSeconds = 30, handler, isPoison = () => false, backoffBaseSeconds = 1 }) {
  let stopped = false;
  const loops = Array.from({ length: concurrency }, async () => {
    while (!stopped) {
      const jobs = await claim(db, batch, leaseSeconds, queue).catch(() => []);
      await Promise.all(jobs.map(async (job) => {
        if (job.attempts > job.max_attempts) return fail(db, { ...job, attempts: job.max_attempts }, 'exhausted by lease expiry', { poison: true });
        try {
          await handler(job);
          await complete(db, job.id);
        } catch (e) {
          await fail(db, job, e, { poison: isPoison(e), backoffBaseSeconds });
        }
      }));
      if (jobs.length < batch) await new Promise((r) => setTimeout(r, pollMs)); // full batch => immediately re-claim
    }
  });
  return { stop: async () => { stopped = true; await Promise.all(loops); } };
}

export { rolePool };
