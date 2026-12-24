// Spike-only connection helpers. NOT production code.
import pg from 'pg';

// Default target: PostgreSQL 17 container from the spike setup (port 55417).
// Override with SPIKE_PG_BASE (e.g. postgres://postgres:spike_super@localhost:55416 for PG 16).
export const BASE = process.env.SPIKE_PG_BASE ?? 'postgres://postgres:spike_super@localhost:55417';

const u = new URL(BASE);
export const HOST = u.hostname;
export const PORT = Number(u.port || 5432);
export const SUPER = { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };

// Spike-only role passwords (throwaway local containers).
export const ROLE_PW = {
  nexus_owner: 'owner_pw',
  nexus_app: 'app_pw',
  nexus_worker: 'worker_pw',
  nexus_system: 'system_pw',
};

export function pool(role, database, opts = {}) {
  const creds = role === 'superuser' ? SUPER : { user: role, password: ROLE_PW[role] };
  return new pg.Pool({ host: HOST, port: PORT, database, ...creds, max: 10, ...opts });
}

export async function superQuery(database, text, params) {
  const p = pool('superuser', database, { max: 1 });
  try {
    return await p.query(text, params);
  } finally {
    await p.end();
  }
}

export function pgErrCode(e) {
  return e?.code ?? e?.cause?.code;
}

export function pgErrMsg(e) {
  return e?.cause?.message ?? e?.message;
}
