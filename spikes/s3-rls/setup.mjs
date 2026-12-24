// Creates the s3_rls database, roles and schema. Role plumbing needs a superuser ONCE (like cluster
// bootstrap); schema objects are created by nexus_owner. Tests never run as the superuser.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, superQuery, ROLE_PW } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DB = 's3_rls';

export async function setupS3() {
  await superQuery('postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  for (const r of ['nexus_owner', 'nexus_app', 'nexus_worker', 'nexus_system', 'nexus_definer']) {
    await superQuery('postgres', `DROP ROLE IF EXISTS ${r}`);
  }
  await superQuery('postgres', `CREATE ROLE nexus_owner LOGIN PASSWORD '${ROLE_PW.nexus_owner}'`);
  await superQuery('postgres', `CREATE ROLE nexus_app LOGIN NOBYPASSRLS PASSWORD '${ROLE_PW.nexus_app}'`);
  await superQuery('postgres', `CREATE ROLE nexus_worker LOGIN NOBYPASSRLS PASSWORD '${ROLE_PW.nexus_worker}'`);
  await superQuery('postgres', `CREATE ROLE nexus_system LOGIN BYPASSRLS PASSWORD '${ROLE_PW.nexus_system}'`);
  // NOLOGIN role that owns the SECURITY DEFINER lookup function (not a runtime login role)
  await superQuery('postgres', `CREATE ROLE nexus_definer NOLOGIN NOBYPASSRLS`);
  await superQuery('postgres', `CREATE DATABASE ${DB} OWNER nexus_owner`);

  // nexus_owner must be able to hand function ownership to nexus_definer without being superuser.
  await superQuery('postgres', `GRANT nexus_definer TO nexus_owner`);
  await superQuery(DB, `GRANT CREATE, USAGE ON SCHEMA public TO nexus_definer`);

  const owner = pool('nexus_owner', DB, { max: 1 });
  try {
    await owner.query(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'));
    await owner.query(fs.readFileSync(path.join(here, 'functions.sql'), 'utf8'));
  } finally {
    await owner.end();
  }
}
