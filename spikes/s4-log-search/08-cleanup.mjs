// S-4 cleanup: drop everything this spike created (schema s4_logsearch incl. the pg_trgm extension created in it) and verify via the catalog.
import { connect, S } from './lib.mjs';
const c = await connect();
await c.query(`SET statement_timeout = 0`);
await c.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
const q = async (sql) => (await c.query(sql)).rows;
const left = {
  schemas: await q(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 's4\_%'`),
  relations: await q(`SELECT relname FROM pg_class WHERE relname LIKE 's4\_%' OR relnamespace::regnamespace::text LIKE 's4\_%'`),
  extensions: await q(`SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`),
  prepared_or_roles: await q(`SELECT rolname FROM pg_roles WHERE rolname LIKE 's4\_%'`),
};
console.log(JSON.stringify(left));
await c.end();
