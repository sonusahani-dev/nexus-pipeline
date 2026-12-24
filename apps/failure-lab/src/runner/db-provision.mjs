// Isolated database provisioning and four-role verification (Milestone 2.2 - Security Audit Fixes).
// Enforces strict isolation from nexus and baseline databases, dedicated lab volume/port,
// explicit credential requirements (no hardcoded passwords), preloads db-identity-guard.cjs
// on all migration/queue subprocesses, and never auto-drops failed databases.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeDatabaseName, sanitizeUrl } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKSPACE_ROOT = path.resolve(HERE, '..', '..', '..', '..');

export const LAB_DB_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 55433,
  volumeName: 'nexus_lab_pgdata',
  prohibitedDevPort: 55432,
  prohibitedDevVolume: 'nexus_pgdata',
});

export const EXPECTED_ROLE_NAMES = Object.freeze({
  OWNER: 'nexus_owner',
  APP: 'nexus_app',
  WORKER: 'nexus_worker',
  MAINT: 'nexus_maint',
});

export const EXPECTED_TENANT_TABLES = Object.freeze([
  'error_groups',
  'incidents',
  'rules',
  'rule_firings',
  'notification_deliveries',
]);

/**
 * Loads the repo-root `.env` file using Node's built-in process.loadEnvFile()
 * (matching packages/database/src/env.ts). Never overrides already-set process.env variables.
 * Safely no-ops if `.env` does not exist.
 */
export function loadRepoEnv(workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  const envFile = path.join(workspaceRoot, '.env');
  const workspaceMarker = path.join(workspaceRoot, 'pnpm-workspace.yaml');
  if (fs.existsSync(envFile) && fs.existsSync(workspaceMarker)) {
    process.loadEnvFile(envFile);
    return true;
  }
  return false;
}

/**
 * Resolves the `pg` module from @nexus/database without adding a direct dependency to failure-lab.
 */
export function resolvePg(workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  const req = createRequire(path.join(workspaceRoot, 'packages', 'database', 'package.json'));
  return req('pg');
}

/**
 * Generates a unique isolated database name matching `nexus_lab_<8 hex chars>`
 * and validates it against the prohibited database blacklist.
 */
export function generateIsolatedDbName(bytes = 4) {
  const hex = randomBytes(bytes).toString('hex');
  return assertSafeDatabaseName(`nexus_lab_${hex}`);
}

/**
 * Validates that the target endpoint and volume belong exclusively to the isolated lab instance
 * and never point at the shared development PostgreSQL port or volume.
 */
export function assertSafeLabEndpoint({
  host = LAB_DB_DEFAULTS.host,
  port = LAB_DB_DEFAULTS.port,
  volumeName = LAB_DB_DEFAULTS.volumeName,
} = {}) {
  const loopHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!loopHosts.has(String(host).toLowerCase())) {
    throw new Error(`Provisioning safety violation: host "${host}" must be loopback`);
  }
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
    throw new Error(`Provisioning configuration error: invalid port "${port}"`);
  }
  if (numPort === LAB_DB_DEFAULTS.prohibitedDevPort) {
    throw new Error(
      `Provisioning safety violation: port ${numPort} is the shared development PostgreSQL port; use isolated lab port ${LAB_DB_DEFAULTS.port}`
    );
  }
  if (volumeName === LAB_DB_DEFAULTS.prohibitedDevVolume) {
    throw new Error(
      `Provisioning safety violation: volume "${volumeName}" is the prohibited development volume; use "${LAB_DB_DEFAULTS.volumeName}"`
    );
  }
  if (volumeName !== LAB_DB_DEFAULTS.volumeName) {
    throw new Error(
      `Provisioning safety violation: unexpected lab volume "${volumeName}", expected "${LAB_DB_DEFAULTS.volumeName}"`
    );
  }
  return { host: String(host), port: numPort, volumeName };
}

function requireCredential(value, envName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Provisioning configuration error: missing required credential ${envName}`);
  }
  return value;
}

/**
 * Builds administrative and four-role PostgreSQL connection URLs for the target isolated database.
 * Fails closed if any required role credential is missing (no hardcoded fallback passwords).
 */
export function buildRoleUrls({
  host = LAB_DB_DEFAULTS.host,
  port = Number(process.env.POSTGRES_LAB_PORT ?? LAB_DB_DEFAULTS.port),
  volumeName = LAB_DB_DEFAULTS.volumeName,
  dbName,
  env = process.env,
  postgresPassword = env.POSTGRES_LAB_PASSWORD,
  ownerPassword = env.NEXUS_OWNER_PASSWORD,
  appPassword = env.NEXUS_APP_PASSWORD,
  workerPassword = env.NEXUS_WORKER_PASSWORD,
  maintPassword = env.NEXUS_MAINT_PASSWORD,
}) {
  const safeDb = assertSafeDatabaseName(dbName);
  const safeEndpoint = assertSafeLabEndpoint({ host, port, volumeName });

  const pgPass = requireCredential(postgresPassword, 'POSTGRES_LAB_PASSWORD');
  const ownPass = requireCredential(ownerPassword, 'NEXUS_OWNER_PASSWORD');
  const appPass = requireCredential(appPassword, 'NEXUS_APP_PASSWORD');
  const wrkPass = requireCredential(workerPassword, 'NEXUS_WORKER_PASSWORD');
  const mntPass = requireCredential(maintPassword, 'NEXUS_MAINT_PASSWORD');

  const mkUrl = (user, pass, db) =>
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${safeEndpoint.host}:${safeEndpoint.port}/${db}`;

  return {
    adminMaintenanceUrl: mkUrl('postgres', pgPass, 'postgres'),
    adminTargetUrl: mkUrl('postgres', pgPass, safeDb),
    roles: {
      OWNER: mkUrl(EXPECTED_ROLE_NAMES.OWNER, ownPass, safeDb),
      APP: mkUrl(EXPECTED_ROLE_NAMES.APP, appPass, safeDb),
      WORKER: mkUrl(EXPECTED_ROLE_NAMES.WORKER, wrkPass, safeDb),
      MAINT: mkUrl(EXPECTED_ROLE_NAMES.MAINT, mntPass, safeDb),
    },
  };
}

/**
 * Checks pg_catalog.pg_database for an existing database with the candidate name.
 * Never connects to or modifies existing databases.
 */
export async function checkCatalogCollision(adminClient, dbName) {
  const safeDb = assertSafeDatabaseName(dbName);
  const res = await adminClient.query(
    'SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1',
    [safeDb]
  );
  return res.rows.length > 0;
}

/**
 * Creates the isolated database owned by nexus_owner and configures database-level isolation.
 */
export async function createDatabaseStep(adminClient, dbName) {
  const safeDb = assertSafeDatabaseName(dbName);
  await adminClient.query(
    `CREATE DATABASE ${safeDb} OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8'`
  );
}

/**
 * Applies UTC timezone, revokes PUBLIC access, and grants database/schema privileges.
 */
export async function applyDatabaseAndSchemaGrants(adminMainClient, adminTargetClient, dbName) {
  const safeDb = assertSafeDatabaseName(dbName);
  await adminMainClient.query(`ALTER DATABASE ${safeDb} SET timezone TO 'UTC'`);
  await adminMainClient.query(`REVOKE ALL ON DATABASE ${safeDb} FROM PUBLIC`);
  await adminMainClient.query(
    `GRANT CONNECT ON DATABASE ${safeDb} TO nexus_owner, nexus_app, nexus_worker, nexus_maint`
  );

  await adminTargetClient.query(
    'GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_maint, nexus_definer, nexus_partitioner'
  );
  await adminTargetClient.query(
    'GRANT CREATE ON SCHEMA public TO nexus_definer, nexus_partitioner'
  );
}

/**
 * Independently connects as each of the four roles (OWNER, APP, WORKER, MAINT) and verifies:
 * - current_database() matches the isolated database
 * - current_user matches the expected role
 * - rolsuper and rolbypassrls are false
 * - expected role memberships hold and APP/WORKER cannot inherit owner/definer/partitioner roles
 */
export async function verifyFourRoles({ dbName, roleUrls, createClient }) {
  const safeDb = assertSafeDatabaseName(dbName);
  const results = {};

  for (const [roleKey, expectedUser] of Object.entries(EXPECTED_ROLE_NAMES)) {
    const url = roleUrls[roleKey];
    if (!url) {
      throw new Error(`Missing connection URL for role ${roleKey}`);
    }

    const client = createClient(url);
    await client.connect();
    try {
      const idRes = await client.query('SELECT current_database() AS db, current_user AS usr');
      const row = idRes.rows[0];
      if (!row || row.db !== safeDb) {
        throw new Error(`Role ${roleKey} resolved database "${row?.db}", expected "${safeDb}"`);
      }
      if (row.usr !== expectedUser) {
        throw new Error(`Role ${roleKey} authenticated as "${row?.usr}", expected "${expectedUser}"`);
      }

      const privRes = await client.query(
        `SELECT
           r.rolsuper,
           r.rolbypassrls,
           has_schema_privilege(r.oid, 'public', 'USAGE') AS has_usage,
           has_schema_privilege(r.oid, 'public', 'CREATE') AS has_create,
           pg_has_role(r.oid, 'nexus_owner', 'MEMBER') AS is_owner,
           pg_has_role(r.oid, 'nexus_definer', 'MEMBER') AS is_definer,
           pg_has_role(r.oid, 'nexus_partitioner', 'MEMBER') AS is_partitioner
         FROM pg_roles r
         WHERE r.rolname = $1`,
        [expectedUser]
      );
      const priv = privRes.rows[0];
      if (!priv) {
        throw new Error(`Role metadata missing for ${expectedUser}`);
      }
      if (priv.rolsuper) {
        throw new Error(`Security violation: role ${expectedUser} must not be superuser`);
      }
      if (priv.rolbypassrls) {
        throw new Error(`Security violation: role ${expectedUser} must not have BYPASSRLS`);
      }

      if (roleKey === 'OWNER') {
        const dbOwnerRes = await client.query(
          `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1`,
          [safeDb]
        );
        if (dbOwnerRes.rows[0]?.owner !== 'nexus_owner') {
          throw new Error(`Database ${safeDb} owner is "${dbOwnerRes.rows[0]?.owner}", expected "nexus_owner"`);
        }
        if (!priv.is_definer || !priv.is_partitioner) {
          throw new Error('Role nexus_owner must be a member of nexus_definer and nexus_partitioner');
        }
      } else {
        if (!priv.has_usage) {
          throw new Error(`Role ${expectedUser} is missing USAGE privilege on schema public`);
        }
        if (priv.is_owner) {
          throw new Error(`Security violation: role ${expectedUser} must not inherit nexus_owner`);
        }
        if (priv.is_definer) {
          throw new Error(`Security violation: role ${expectedUser} must not inherit nexus_definer`);
        }
        if (roleKey === 'MAINT') {
          if (!priv.is_partitioner) {
            throw new Error('Role nexus_maint must be a member of nexus_partitioner');
          }
        } else {
          if (priv.has_create) {
            throw new Error(`Security violation: role ${expectedUser} must not have CREATE on schema public`);
          }
          if (priv.is_partitioner) {
            throw new Error(`Security violation: role ${expectedUser} must not inherit nexus_partitioner`);
          }
        }
      }

      results[roleKey] = {
        user: row.usr,
        database: row.db,
        rolsuper: priv.rolsuper,
        rolbypassrls: priv.rolbypassrls,
        hasUsage: priv.has_usage,
        hasCreate: priv.has_create,
        isOwner: Boolean(priv.is_owner),
        isDefiner: Boolean(priv.is_definer),
        isPartitioner: Boolean(priv.is_partitioner),
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  return results;
}

/**
 * Builds the hardened child environment with db-identity-guard.cjs preloaded via NODE_OPTIONS.
 */
export function buildGuardedChildEnv({ dbName, roleUrls, label, identityDir, workspaceRoot }) {
  const guardPath = path.join(workspaceRoot, 'tools', 'e2e', 'db-identity-guard.cjs').replaceAll('\\', '/');
  const existingNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  return {
    ...process.env,
    DATABASE_URL_OWNER: roleUrls.OWNER,
    DATABASE_URL_APP: roleUrls.APP,
    DATABASE_URL_WORKER: roleUrls.WORKER,
    DATABASE_URL_MAINT: roleUrls.MAINT,
    NEXUS_E2E_EXPECT_DB: dbName,
    NEXUS_E2E_LABEL: label,
    NEXUS_E2E_IDENTITY_DIR: identityDir,
    NEXUS_E2E_PG_FROM: path.join(workspaceRoot, 'packages', 'database', 'package.json'),
    NODE_OPTIONS: `${existingNodeOpts}--require "${guardPath}"`.trim(),
  };
}

/**
 * Executes a Node CLI script with db-identity-guard.cjs preloaded.
 */
export function runGuardedSubprocess({
  label,
  scriptRelativePath,
  dbName,
  roleUrls,
  identityDir,
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  execFn = spawnSync,
}) {
  const scriptPath = path.join(workspaceRoot, scriptRelativePath);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Required CLI artifact not found: ${scriptPath} (run pnpm build first)`);
  }

  const env = buildGuardedChildEnv({ dbName, roleUrls, label, identityDir, workspaceRoot });
  const res = execFn(process.execPath, [scriptPath], {
    cwd: workspaceRoot,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });

  if (res.status !== 0) {
    throw new Error(
      `Guarded subprocess "${label}" failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 1000)}`
    );
  }

  return {
    label,
    exitCode: res.status,
    stdout: (res.stdout || '').trim(),
  };
}

/**
 * Verifies that migrations, pgboss schema, all 5 expected tenant tables, and RLS are active.
 */
export async function verifyIsolatedSchema(ownerClient, { expectedMigrationCount = 17 } = {}) {
  const migRes = await ownerClient.query('SELECT count(*)::int AS count FROM schema_migrations');
  const migrationCount = migRes.rows[0]?.count ?? 0;
  if (migrationCount < expectedMigrationCount) {
    throw new Error(`Expected at least ${expectedMigrationCount} migrations applied, found ${migrationCount}`);
  }

  const pgbossRes = await ownerClient.query(
    `SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'pgboss'`
  );
  const pgbossTableCount = pgbossRes.rows[0]?.count ?? 0;
  if (pgbossTableCount === 0) {
    throw new Error('pgboss schema has no tables after queue installation');
  }

  const rlsRes = await ownerClient.query(
    `SELECT relname, relrowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])`,
    [EXPECTED_TENANT_TABLES]
  );

  const byName = new Map(rlsRes.rows.map((r) => [r.relname, Boolean(r.relrowsecurity)]));
  const missingTables = EXPECTED_TENANT_TABLES.filter((t) => !byName.has(t));
  if (missingTables.length > 0) {
    throw new Error(
      `Missing expected tenant tables (${byName.size}/${EXPECTED_TENANT_TABLES.length} found): ${missingTables.join(', ')}`
    );
  }

  const disabledRls = EXPECTED_TENANT_TABLES.filter((t) => byName.get(t) !== true);
  if (disabledRls.length > 0) {
    throw new Error(`RLS is not enabled on tenant tables: ${disabledRls.join(', ')}`);
  }

  return {
    migrationCount,
    pgbossTableCount,
    rlsVerifiedTables: [...EXPECTED_TENANT_TABLES],
  };
}

/**
 * Sanitizes provisioning receipt data so no credentials or raw connection strings are persisted.
 */
export function buildProvisioningReceipt({
  dbName,
  roleUrls,
  status,
  stepsCompleted,
  databaseCreated = false,
  failureStage = null,
  roleVerification = null,
  schemaVerification = null,
  error = null,
  startedAt,
  completedAt = new Date().toISOString(),
}) {
  return {
    milestone: '2.2',
    database: dbName,
    database_created: databaseCreated,
    status,
    failure_stage: failureStage,
    started_at: startedAt,
    completed_at: completedAt,
    steps_completed: stepsCompleted,
    sanitized_urls: Object.fromEntries(
      Object.entries(roleUrls).map(([k, v]) => [k, sanitizeUrl(v)])
    ),
    role_verification: roleVerification,
    schema_verification: schemaVerification,
    error: error ? error.message : null,
  };
}

/**
 * Executes the Milestone 2.2 isolated database provisioning lifecycle.
 * Never drops a database on failure; preserves evidence and stops immediately.
 */
export async function provisionIsolatedDatabase({
  host = LAB_DB_DEFAULTS.host,
  port = Number(process.env.POSTGRES_LAB_PORT ?? LAB_DB_DEFAULTS.port),
  volumeName = LAB_DB_DEFAULTS.volumeName,
  env = process.env,
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  receiptPath = null,
  identityDir = path.join(workspaceRoot, 'apps', 'failure-lab', '.tmp-identity'),
  pgModule = null,
  execFn = spawnSync,
} = {}) {
  const startedAt = new Date().toISOString();
  const stepsCompleted = [];
  const pg = pgModule ?? resolvePg(workspaceRoot);
  const createClient = (connectionString) => new pg.Client({ connectionString });

  let dbName = null;
  let urls = null;
  let databaseCreated = false;
  let failureStage = 'configuration';
  let roleVerification = null;
  let schemaVerification = null;

  try {
    assertSafeLabEndpoint({ host, port, volumeName });

    // Steps 1-3: Generate candidate name, validate against blacklist, and check catalog collisions.
    failureStage = 'connection';
    const maxAttempts = 3;
    let selectedName = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidate = generateIsolatedDbName();
      const candidateUrls = buildRoleUrls({ host, port, volumeName, dbName: candidate, env });
      const adminClient = createClient(candidateUrls.adminMaintenanceUrl);
      await adminClient.connect();
      try {
        const exists = await checkCatalogCollision(adminClient, candidate);
        if (!exists) {
          selectedName = candidate;
          urls = candidateUrls;
          break;
        }
      } finally {
        await adminClient.end().catch(() => undefined);
      }
    }

    if (!selectedName || !urls) {
      throw new Error('Failed to find a non-colliding isolated database name after 3 attempts');
    }
    dbName = selectedName;
    stepsCompleted.push('generate_identity', 'blacklist_check', 'catalog_collision_check');

    // Step 4a: Create isolated database (recorded immediately on success).
    failureStage = 'database_creation';
    const adminMain = createClient(urls.adminMaintenanceUrl);
    await adminMain.connect();
    try {
      await createDatabaseStep(adminMain, dbName);
      databaseCreated = true;
      stepsCompleted.push('create_database');

      // Step 4b: Apply database timezone/connect grants and public schema grants.
      failureStage = 'schema_grants';
      const adminTarget = createClient(urls.adminTargetUrl);
      await adminTarget.connect();
      try {
        await applyDatabaseAndSchemaGrants(adminMain, adminTarget, dbName);
        stepsCompleted.push('grant_schema');
      } finally {
        await adminTarget.end().catch(() => undefined);
      }
    } finally {
      await adminMain.end().catch(() => undefined);
    }

    // Steps 5-6: Verify owner and all four role connections + privileges independently.
    failureStage = 'role_verification';
    roleVerification = await verifyFourRoles({
      dbName,
      roleUrls: urls.roles,
      createClient,
    });
    stepsCompleted.push('verify_owner', 'verify_four_roles');

    fs.mkdirSync(identityDir, { recursive: true });

    // Step 7: Apply migrations under db-identity-guard.cjs.
    failureStage = 'migrations';
    runGuardedSubprocess({
      label: 'boot-migrate',
      scriptRelativePath: path.join('packages', 'database', 'dist', 'migrate-cli.js'),
      dbName,
      roleUrls: urls.roles,
      identityDir,
      workspaceRoot,
      execFn,
    });
    stepsCompleted.push('apply_migrations');

    // Step 8: Install pg-boss queues under db-identity-guard.cjs.
    failureStage = 'queue_install';
    runGuardedSubprocess({
      label: 'boot-queue-install',
      scriptRelativePath: path.join('apps', 'api', 'dist', 'cli', 'queue-install.js'),
      dbName,
      roleUrls: urls.roles,
      identityDir,
      workspaceRoot,
      execFn,
    });
    stepsCompleted.push('install_queues');

    // Step 9: Verify isolated schema, migrations, pgboss, and RLS.
    failureStage = 'schema_verification';
    const ownerClient = createClient(urls.roles.OWNER);
    await ownerClient.connect();
    try {
      schemaVerification = await verifyIsolatedSchema(ownerClient);
    } finally {
      await ownerClient.end().catch(() => undefined);
    }
    stepsCompleted.push('verify_schema');

    // Step 10: Build and optionally persist sanitized provisioning receipt.
    failureStage = null;
    const receipt = buildProvisioningReceipt({
      dbName,
      roleUrls: urls.roles,
      status: 'READY',
      databaseCreated,
      failureStage: null,
      stepsCompleted,
      roleVerification,
      schemaVerification,
      startedAt,
    });
    if (receiptPath) {
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    }
    stepsCompleted.push('write_receipt');
    return receipt;
  } catch (err) {
    const failureReceipt = buildProvisioningReceipt({
      dbName,
      roleUrls: urls?.roles ?? {},
      status: 'FAILED',
      databaseCreated,
      failureStage,
      stepsCompleted,
      roleVerification,
      schemaVerification,
      error: err,
      startedAt,
    });
    if (receiptPath) {
      try {
        fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
        fs.writeFileSync(receiptPath, JSON.stringify(failureReceipt, null, 2) + '\n', 'utf8');
      } catch {
        // Preserve original error
      }
    }
    throw err;
  }
}
