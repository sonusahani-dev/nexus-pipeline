#!/bin/bash
# Local-development bootstrap of the NEXUS database roles (ADR-003 3.1, DATABASE.md 2). Runs once, as the PostgreSQL
# superuser, on first container start. In real deployments a DBA/IaC creates these roles; the application never
# connects as a superuser. Passwords are throwaway dev values from the environment.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<EOSQL
-- Login roles (one per runtime responsibility; none is a superuser, none has BYPASSRLS)
CREATE ROLE nexus_owner  LOGIN NOBYPASSRLS PASSWORD '${NEXUS_OWNER_PASSWORD}';   -- migrations only; owns ordinary objects
CREATE ROLE nexus_app    LOGIN NOBYPASSRLS PASSWORD '${NEXUS_APP_PASSWORD}';     -- API runtime
CREATE ROLE nexus_worker LOGIN NOBYPASSRLS PASSWORD '${NEXUS_WORKER_PASSWORD}';  -- worker runtime
CREATE ROLE nexus_maint  LOGIN NOBYPASSRLS PASSWORD '${NEXUS_MAINT_PASSWORD}';   -- partition maintenance job only

-- NOLOGIN roles that exist only to own specific objects
CREATE ROLE nexus_definer     NOLOGIN NOBYPASSRLS;  -- owns the SECURITY DEFINER API-key lookup function (ADR-003 3.4)
CREATE ROLE nexus_partitioner NOLOGIN NOBYPASSRLS;  -- owns ONLY the partitioned telemetry tables (ADR-003 3.1)

-- Membership needed so nexus_owner can hand ownership over without being a superuser (validated in spike S-3/S-5),
-- and so the maintenance login inherits partition DDL ownership and nothing else.
GRANT nexus_definer     TO nexus_owner;
GRANT nexus_partitioner TO nexus_owner;
GRANT nexus_partitioner TO nexus_maint;

ALTER DATABASE ${POSTGRES_DB} OWNER TO nexus_owner;
ALTER DATABASE ${POSTGRES_DB} SET timezone TO 'UTC';
REVOKE ALL ON DATABASE ${POSTGRES_DB} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO nexus_owner, nexus_app, nexus_worker, nexus_maint;

-- Schema privileges (ALTER ... OWNER TO requires the new owner to hold CREATE on the schema)
GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_maint, nexus_definer, nexus_partitioner;
GRANT CREATE ON SCHEMA public TO nexus_definer, nexus_partitioner;
EOSQL
