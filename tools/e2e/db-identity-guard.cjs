'use strict';
// Runtime database identity guard for the processes the E2E runner spawns (test tooling only; preloaded with NODE_OPTIONS=--require, product code is untouched).
// It runs INSIDE the spawned API and worker processes and does not trust the launching shell:
//   1. every DATABASE_URL_* variable of THIS process must name the expected database (NEXUS_E2E_EXPECT_DB), otherwise the process exits 86 at once;
//   2. every pg client constructed in this process that connects to a different database makes the process exit 86 (pg.Client.prototype.connect is wrapped);
//   3. (long-running processes only) one real connection per role asks the server `SELECT current_database()` and compares it with the expected name;
//      the result is written to NEXUS_E2E_IDENTITY_DIR/identity-<label>.json so the runner can wait for it and fail the whole run on a mismatch.
// A missing NEXUS_E2E_EXPECT_DB is a failure (fail closed).
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const expected = process.env.NEXUS_E2E_EXPECT_DB;
const label = process.env.NEXUS_E2E_LABEL || `pid${process.pid}`;
const dir = process.env.NEXUS_E2E_IDENTITY_DIR;
const roles = ['OWNER', 'APP', 'WORKER', 'MAINT'];
const report = (obj) => { try { if (dir) fs.writeFileSync(path.join(dir, `identity-${label}.json`), JSON.stringify({ label, pid: process.pid, expected, ...obj })); } catch { /* the runner will time out and fail */ } };
const fail = (msg) => { report({ ok: false, error: msg }); process.stderr.write(`[e2e-db-guard] ${label}: ${msg}\n`); process.exit(86); };

if (!expected) fail('NEXUS_E2E_EXPECT_DB is not set');
const dbOf = (u) => { try { return decodeURIComponent(new URL(u).pathname.slice(1)); } catch { return null; } };

const urls = {};
for (const r of roles) {
  const u = process.env[`DATABASE_URL_${r}`];
  if (!u) fail(`DATABASE_URL_${r} is not set in this process`);
  const name = dbOf(u);
  if (name !== expected) fail(`DATABASE_URL_${r} names database "${name}", expected "${expected}"`);
  urls[r] = u;
}

let pg;
try { pg = createRequire(process.env.NEXUS_E2E_PG_FROM || path.join(process.cwd(), 'package.json'))('pg'); } catch (e) { fail(`cannot load pg: ${e.message}`); }

const originalConnect = pg.Client.prototype.connect;
pg.Client.prototype.connect = function guardedConnect(...args) {
  if (this.database !== expected) fail(`a pg client tried to connect to database "${this.database}", expected "${expected}"`);
  return originalConnect.apply(this, args);
};

if (!/^boot/.test(label)) {
  (async () => {
    const seen = {};
    for (const r of roles) {
      const c = new pg.Client({ connectionString: urls[r] });
      await c.connect();
      try { seen[r] = (await c.query('SELECT current_database() AS d')).rows[0].d; } finally { await c.end(); }
      if (seen[r] !== expected) fail(`role ${r} resolved current_database() = "${seen[r]}", expected "${expected}"`);
    }
    report({ ok: true, current_database: seen });
  })().catch((e) => fail(`identity check failed: ${e.message}`));
}
