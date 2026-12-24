// Unit tests for Milestone 2.2 isolated database provisioning (hermetic / mocked pg & subprocesses).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LAB_DB_DEFAULTS,
  EXPECTED_TENANT_TABLES,
  loadRepoEnv,
  assertSafeLabEndpoint,
  generateIsolatedDbName,
  buildRoleUrls,
  buildGuardedChildEnv,
  verifyFourRoles,
  verifyIsolatedSchema,
  provisionIsolatedDatabase,
  DEFAULT_WORKSPACE_ROOT,
} from '../src/runner/db-provision.mjs';
import { ALLOWED_DB_PATTERN } from '../src/runner/config.mjs';

const TEST_ENV = {
  POSTGRES_LAB_PASSWORD: 'test-pg-password',
  NEXUS_OWNER_PASSWORD: 'test-owner-password',
  NEXUS_APP_PASSWORD: 'test-app-password',
  NEXUS_WORKER_PASSWORD: 'test-worker-password',
  NEXUS_MAINT_PASSWORD: 'test-maint-password',
};

function createHappyMockClientClass(executedSql = []) {
  return class MockClient {
    constructor({ connectionString }) {
      const parsed = new URL(connectionString);
      this.user = decodeURIComponent(parsed.username);
      this.db = parsed.pathname.slice(1);
    }
    async connect() {}
    async end() {}
    async query(sqlText) {
      executedSql.push({ user: this.user, db: this.db, sql: sqlText });
      if (sqlText.includes('pg_catalog.pg_database')) return { rows: [] };
      if (sqlText.includes('current_database()')) return { rows: [{ db: this.db, usr: this.user }] };
      if (sqlText.includes('FROM pg_roles')) {
        return {
          rows: [
            {
              rolsuper: false,
              rolbypassrls: false,
              has_usage: true,
              has_create: this.user === 'nexus_maint',
              is_owner: this.user === 'nexus_owner',
              is_definer: this.user === 'nexus_owner',
              is_partitioner: this.user === 'nexus_owner' || this.user === 'nexus_maint',
            },
          ],
        };
      }
      if (sqlText.includes('pg_get_userbyid')) return { rows: [{ owner: 'nexus_owner' }] };
      if (sqlText.includes('schema_migrations')) return { rows: [{ count: 17 }] };
      if (sqlText.includes("table_schema = 'pgboss'")) return { rows: [{ count: 4 }] };
      if (sqlText.includes('relrowsecurity')) {
        return {
          rows: EXPECTED_TENANT_TABLES.map((relname) => ({ relname, relrowsecurity: true })),
        };
      }
      return { rows: [] };
    }
  };
}

test('db-provision: generateIsolatedDbName produces valid nexus_lab_<hex> names', () => {
  const name1 = generateIsolatedDbName();
  const name2 = generateIsolatedDbName();
  assert.match(name1, ALLOWED_DB_PATTERN);
  assert.match(name2, ALLOWED_DB_PATTERN);
  assert.notEqual(name1, name2);
});

test('db-provision: 10 & 11. dedicated lab volume/endpoint configuration and prohibited dev volume/port rejection', () => {
  const ok = assertSafeLabEndpoint({
    host: '127.0.0.1',
    port: LAB_DB_DEFAULTS.port,
    volumeName: LAB_DB_DEFAULTS.volumeName,
  });
  assert.equal(ok.port, 55433);
  assert.equal(ok.volumeName, 'nexus_lab_pgdata');

  // Prohibited dev port (55432)
  assert.throws(
    () => assertSafeLabEndpoint({ host: '127.0.0.1', port: 55432, volumeName: 'nexus_lab_pgdata' }),
    /shared development PostgreSQL port/
  );

  // Prohibited dev volume (nexus_pgdata)
  assert.throws(
    () => assertSafeLabEndpoint({ host: '127.0.0.1', port: 55433, volumeName: 'nexus_pgdata' }),
    /prohibited development volume/
  );

  // Non-loopback host
  assert.throws(
    () => assertSafeLabEndpoint({ host: 'db.prod.example.com', port: 55433, volumeName: 'nexus_lab_pgdata' }),
    /must be loopback/
  );

  // Verify docker-compose.lab.yml uses dedicated volume and loopback port 55433
  const composeLab = fs.readFileSync(path.join(DEFAULT_WORKSPACE_ROOT, 'docker-compose.lab.yml'), 'utf8');
  const composeLabNoComments = composeLab.replace(/#.*$/gm, '');
  assert.match(composeLabNoComments, /nexus_lab_pgdata/);
  assert.match(composeLabNoComments, /127\.0\.0\.1:\$\{POSTGRES_LAB_PORT:-55433\}:5432/);
  assert.equal(composeLabNoComments.includes('nexus_pgdata'), false);
});

test('db-provision: 4. buildRoleUrls requires explicit credentials and rejects missing credentials', () => {
  const urls = buildRoleUrls({
    dbName: 'nexus_lab_a1b2c3d4',
    env: TEST_ENV,
  });
  assert.ok(urls.adminMaintenanceUrl.endsWith('/postgres'));
  assert.ok(urls.roles.OWNER.includes('127.0.0.1:55433/nexus_lab_a1b2c3d4'));

  for (const key of ['POSTGRES_LAB_PASSWORD', 'NEXUS_OWNER_PASSWORD', 'NEXUS_APP_PASSWORD', 'NEXUS_WORKER_PASSWORD', 'NEXUS_MAINT_PASSWORD']) {
    const partial = { ...TEST_ENV };
    delete partial[key];
    assert.throws(
      () => buildRoleUrls({ dbName: 'nexus_lab_a1b2c3d4', env: partial }),
      /missing required credential/
    );
  }

  // Dev POSTGRES_PASSWORD alone must NEVER satisfy POSTGRES_LAB_PASSWORD
  const devOnlyEnv = { ...TEST_ENV, POSTGRES_PASSWORD: 'nexus_dev_superuser' };
  delete devOnlyEnv.POSTGRES_LAB_PASSWORD;
  assert.throws(
    () => buildRoleUrls({ dbName: 'nexus_lab_a1b2c3d4', env: devOnlyEnv }),
    /missing required credential POSTGRES_LAB_PASSWORD/
  );
});

test('db-provision: 5. loadRepoEnv loads .env without overriding existing process.env values', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-lab-env-'));
  fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n', 'utf8');
  fs.writeFileSync(
    path.join(tmpDir, '.env'),
    'NEXUS_LAB_TEST_EXISTING=from_dotenv\nNEXUS_LAB_TEST_NEW=from_dotenv_new\n',
    'utf8'
  );

  const prevExisting = process.env.NEXUS_LAB_TEST_EXISTING;
  const prevNew = process.env.NEXUS_LAB_TEST_NEW;
  process.env.NEXUS_LAB_TEST_EXISTING = 'from_process_env';
  delete process.env.NEXUS_LAB_TEST_NEW;

  try {
    const loaded = loadRepoEnv(tmpDir);
    assert.equal(loaded, true);
    assert.equal(process.env.NEXUS_LAB_TEST_EXISTING, 'from_process_env');
    assert.equal(process.env.NEXUS_LAB_TEST_NEW, 'from_dotenv_new');

    // Missing .env safely returns false
    const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-lab-noenv-'));
    try {
      assert.equal(loadRepoEnv(missingDir), false);
    } finally {
      fs.rmSync(missingDir, { recursive: true, force: true });
    }
  } finally {
    if (prevExisting === undefined) delete process.env.NEXUS_LAB_TEST_EXISTING;
    else process.env.NEXUS_LAB_TEST_EXISTING = prevExisting;
    if (prevNew === undefined) delete process.env.NEXUS_LAB_TEST_NEW;
    else process.env.NEXUS_LAB_TEST_NEW = prevNew;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('db-provision: buildGuardedChildEnv preloads db-identity-guard.cjs and sets NEXUS_E2E_EXPECT_DB', () => {
  const urls = buildRoleUrls({ dbName: 'nexus_lab_deadbeef', env: TEST_ENV });
  const env = buildGuardedChildEnv({
    dbName: 'nexus_lab_deadbeef',
    roleUrls: urls.roles,
    label: 'boot-migrate',
    identityDir: '/tmp/id',
    workspaceRoot: DEFAULT_WORKSPACE_ROOT,
  });

  assert.equal(env.NEXUS_E2E_EXPECT_DB, 'nexus_lab_deadbeef');
  assert.equal(env.NEXUS_E2E_LABEL, 'boot-migrate');
  assert.match(env.NODE_OPTIONS, /--require ".*db-identity-guard\.cjs"/);
});

test('db-provision: 1, 2, 3. verifyIsolatedSchema checks all 5 tenant tables and RLS enabled', async () => {
  const makeOwnerClient = (rlsRows) => ({
    async query(sqlText) {
      if (sqlText.includes('schema_migrations')) return { rows: [{ count: 17 }] };
      if (sqlText.includes("table_schema = 'pgboss'")) return { rows: [{ count: 4 }] };
      if (sqlText.includes('relrowsecurity')) return { rows: rlsRows };
      return { rows: [] };
    },
  });

  // 1. All 5 present and RLS enabled
  const ok = await verifyIsolatedSchema(
    makeOwnerClient(EXPECTED_TENANT_TABLES.map((relname) => ({ relname, relrowsecurity: true })))
  );
  assert.equal(ok.rlsVerifiedTables.length, 5);

  // 2. Missing expected tenant table (e.g., notification_deliveries missing)
  await assert.rejects(
    () =>
      verifyIsolatedSchema(
        makeOwnerClient(
          EXPECTED_TENANT_TABLES.filter((t) => t !== 'notification_deliveries').map((relname) => ({
            relname,
            relrowsecurity: true,
          }))
        )
      ),
    /Missing expected tenant tables.*notification_deliveries/
  );

  // 3. RLS disabled on a tenant table
  await assert.rejects(
    () =>
      verifyIsolatedSchema(
        makeOwnerClient(
          EXPECTED_TENANT_TABLES.map((relname) => ({
            relname,
            relrowsecurity: relname !== 'incidents',
          }))
        )
      ),
    /RLS is not enabled on tenant tables: incidents/
  );
});

test('db-provision: 9. verifyFourRoles enforces negative role memberships for APP, WORKER, and MAINT', async () => {
  const dbName = 'nexus_lab_11223344';
  const urls = buildRoleUrls({ dbName, env: TEST_ENV });

  // APP inherits nexus_owner -> rejected
  await assert.rejects(
    () =>
      verifyFourRoles({
        dbName,
        roleUrls: urls.roles,
        createClient: (connStr) => {
          const user = decodeURIComponent(new URL(connStr).username);
          return {
            async connect() {},
            async end() {},
            async query(sqlText) {
              if (sqlText.includes('current_database()')) return { rows: [{ db: dbName, usr: user }] };
              if (sqlText.includes('FROM pg_roles')) {
                return {
                  rows: [
                    {
                      rolsuper: false,
                      rolbypassrls: false,
                      has_usage: true,
                      has_create: false,
                      is_owner: user === 'nexus_owner' || user === 'nexus_app',
                      is_definer: user === 'nexus_owner',
                      is_partitioner: user === 'nexus_owner' || user === 'nexus_maint',
                    },
                  ],
                };
              }
              return { rows: [{ owner: 'nexus_owner' }] };
            },
          };
        },
      }),
    /must not inherit nexus_owner/
  );

  // WORKER inherits nexus_partitioner -> rejected
  await assert.rejects(
    () =>
      verifyFourRoles({
        dbName,
        roleUrls: urls.roles,
        createClient: (connStr) => {
          const user = decodeURIComponent(new URL(connStr).username);
          return {
            async connect() {},
            async end() {},
            async query(sqlText) {
              if (sqlText.includes('current_database()')) return { rows: [{ db: dbName, usr: user }] };
              if (sqlText.includes('FROM pg_roles')) {
                return {
                  rows: [
                    {
                      rolsuper: false,
                      rolbypassrls: false,
                      has_usage: true,
                      has_create: false,
                      is_owner: user === 'nexus_owner',
                      is_definer: user === 'nexus_owner',
                      is_partitioner: user === 'nexus_owner' || user === 'nexus_maint' || user === 'nexus_worker',
                    },
                  ],
                };
              }
              return { rows: [{ owner: 'nexus_owner' }] };
            },
          };
        },
      }),
    /must not inherit nexus_partitioner/
  );
});

test('db-provision: 6, 7, 8, 12. failure receipts record exact stage, database_created, and never DROP DATABASE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-lab-fail-'));

  try {
    // 6. Partial failure after CREATE DATABASE (fails on GRANT USAGE ON SCHEMA public)
    const sqlLog1 = [];
    const BaseMock1 = createHappyMockClientClass(sqlLog1);
    class GrantFailMock extends BaseMock1 {
      async query(sqlText) {
        if (sqlText.includes('GRANT USAGE ON SCHEMA public')) {
          throw new Error('simulated grant failure');
        }
        return super.query(sqlText);
      }
    }
    const receiptPath1 = path.join(tmpDir, 'r1.json');
    await assert.rejects(
      () =>
        provisionIsolatedDatabase({
          env: TEST_ENV,
          receiptPath: receiptPath1,
          identityDir: path.join(tmpDir, 'id1'),
          pgModule: { Client: GrantFailMock },
          execFn: () => ({ status: 0, stdout: 'ok', stderr: '' }),
        }),
      /simulated grant failure/
    );
    const r1 = JSON.parse(fs.readFileSync(receiptPath1, 'utf8'));
    assert.equal(r1.status, 'FAILED');
    assert.equal(r1.database_created, true);
    assert.equal(r1.failure_stage, 'schema_grants');
    assert.ok(r1.steps_completed.includes('create_database'));
    assert.equal(r1.steps_completed.includes('grant_schema'), false);
    assert.equal(sqlLog1.some((q) => /DROP DATABASE/i.test(q.sql)), false);

    // 7. Migration subprocess failure
    const sqlLog2 = [];
    const receiptPath2 = path.join(tmpDir, 'r2.json');
    await assert.rejects(
      () =>
        provisionIsolatedDatabase({
          env: TEST_ENV,
          receiptPath: receiptPath2,
          identityDir: path.join(tmpDir, 'id2'),
          pgModule: { Client: createHappyMockClientClass(sqlLog2) },
          execFn: () => ({ status: 86, stdout: '', stderr: 'guard exit 86' }),
        }),
      /boot-migrate.*failed \(exit 86\)/
    );
    const r2 = JSON.parse(fs.readFileSync(receiptPath2, 'utf8'));
    assert.equal(r2.status, 'FAILED');
    assert.equal(r2.database_created, true);
    assert.equal(r2.failure_stage, 'migrations');
    assert.equal(sqlLog2.some((q) => /DROP DATABASE/i.test(q.sql)), false);

    // 8. Queue installation subprocess failure
    const sqlLog3 = [];
    const receiptPath3 = path.join(tmpDir, 'r3.json');
    let callIdx = 0;
    await assert.rejects(
      () =>
        provisionIsolatedDatabase({
          env: TEST_ENV,
          receiptPath: receiptPath3,
          identityDir: path.join(tmpDir, 'id3'),
          pgModule: { Client: createHappyMockClientClass(sqlLog3) },
          execFn: () => {
            callIdx++;
            return callIdx === 1
              ? { status: 0, stdout: 'ok', stderr: '' }
              : { status: 1, stdout: '', stderr: 'queue install failed' };
          },
        }),
      /boot-queue-install.*failed \(exit 1\)/
    );
    const r3 = JSON.parse(fs.readFileSync(receiptPath3, 'utf8'));
    assert.equal(r3.status, 'FAILED');
    assert.equal(r3.database_created, true);
    assert.equal(r3.failure_stage, 'queue_install');
    assert.ok(r3.steps_completed.includes('apply_migrations'));
    assert.equal(sqlLog3.some((q) => /DROP DATABASE/i.test(q.sql)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('db-provision: full happy path succeeds, sanitizes receipt, and never drops database', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-lab-ok-'));
  const receiptPath = path.join(tmpDir, 'receipt.json');
  const executedSql = [];

  try {
    const receipt = await provisionIsolatedDatabase({
      env: TEST_ENV,
      receiptPath,
      identityDir: path.join(tmpDir, 'id'),
      pgModule: { Client: createHappyMockClientClass(executedSql) },
      execFn: () => ({ status: 0, stdout: 'ok', stderr: '' }),
    });

    assert.equal(receipt.status, 'READY');
    assert.equal(receipt.database_created, true);
    assert.equal(receipt.failure_stage, null);
    assert.match(receipt.database, ALLOWED_DB_PATTERN);
    assert.equal(receipt.schema_verification.migrationCount, 17);
    assert.equal(receipt.schema_verification.rlsVerifiedTables.length, 5);
    assert.equal(executedSql.some((q) => /DROP DATABASE/i.test(q.sql)), false);

    const saved = fs.readFileSync(receiptPath, 'utf8');
    assert.ok(saved.includes('***:***'));
    assert.equal(saved.includes('test-owner-password'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
