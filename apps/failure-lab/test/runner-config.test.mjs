// Unit tests for runner configuration and safety guards (Milestone 2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRunnerConfig,
  assertSafeDatabaseName,
  sanitizeUrl,
  PROHIBITED_DATABASES,
  CONFIG_LIMITS,
} from '../src/runner/config.mjs';

test('runner-config: validates a correct local runner configuration', () => {
  const valid = validateRunnerConfig({
    scenarioId: 'elevated-500s',
    seed: 42,
    noise: 'L0',
    apiUrl: 'http://127.0.0.1:3001',
    expectDb: 'nexus_lab_a1b2c3d4e5',
    orgName: 'lab-elevated-500s-42-test',
    settleTimeoutMs: 90_000,
    pollIntervalMs: 1_000,
  });

  assert.equal(valid.scenarioId, 'elevated-500s');
  assert.equal(valid.seed, 42);
  assert.equal(valid.noise, 'L0');
  assert.equal(valid.apiUrl, 'http://127.0.0.1:3001');
  assert.equal(valid.expectDb, 'nexus_lab_a1b2c3d4e5');
  assert.equal(valid.orgName, 'lab-elevated-500s-42-test');
  assert.equal(valid.settleTimeoutMs, 90_000);
  assert.equal(valid.pollIntervalMs, 1_000);
});

test('runner-config: strictly rejects prohibited databases', () => {
  for (const prohibited of PROHIBITED_DATABASES) {
    assert.throws(
      () => assertSafeDatabaseName(prohibited),
      /strictly prohibited/,
      `Should have rejected ${prohibited}`
    );
  }
  for (const badPattern of ['nexus_test', 'nexus_dev', 'prod_db', 'postgres']) {
    assert.throws(
      () => assertSafeDatabaseName(badPattern),
      /must match pattern nexus_lab_<hex>/
    );
  }
  assert.equal(assertSafeDatabaseName('nexus_lab_12345678'), 'nexus_lab_12345678');
});

test('runner-config: strictly rejects non-loopback hosts', () => {
  assert.throws(
    () =>
      validateRunnerConfig({
        scenarioId: 'elevated-500s',
        seed: 42,
        apiUrl: 'http://api.remote.example:3001',
        expectDb: 'nexus_lab_a1b2c3d4e5',
      }),
    /only loopback or a host listed in NEXUS_LAB_ALLOWED_HOSTS is allowed|not loopback/
  );
});

test('runner-config: strictly rejects production mode', () => {
  assert.throws(
    () =>
      validateRunnerConfig(
        {
          scenarioId: 'elevated-500s',
          seed: 42,
          apiUrl: 'http://127.0.0.1:3001',
          expectDb: 'nexus_lab_a1b2c3d4e5',
        },
        { NODE_ENV: 'production' }
      ),
    /refuses to run when NODE_ENV=production/
  );
});

test('runner-config: rejects out-of-range timeouts and intervals', () => {
  const base = {
    scenarioId: 'elevated-500s',
    seed: 42,
    apiUrl: 'http://127.0.0.1:3001',
    expectDb: 'nexus_lab_a1b2c3d4e5',
  };

  assert.throws(() => validateRunnerConfig({ ...base, settleTimeoutMs: 500 }), /settleTimeoutMs must be between/);
  assert.throws(() => validateRunnerConfig({ ...base, settleTimeoutMs: 500_000 }), /settleTimeoutMs must be between/);
  assert.throws(() => validateRunnerConfig({ ...base, pollIntervalMs: 50 }), /pollIntervalMs must be between/);
  assert.throws(() => validateRunnerConfig({ ...base, pollIntervalMs: 20_000 }), /pollIntervalMs must be between/);
});

test('runner-config: sanitizeUrl strips passwords and credentials', () => {
  assert.equal(
    sanitizeUrl('postgres://nexus_owner:secret_pw@127.0.0.1:5432/nexus_lab_123'),
    'postgres://***:***@127.0.0.1:5432/nexus_lab_123'
  );
  assert.equal(sanitizeUrl('http://user:pw@127.0.0.1:3001'), 'http://***:***@127.0.0.1:3001/');
  assert.equal(sanitizeUrl('http://127.0.0.1:3001'), 'http://127.0.0.1:3001/');
  assert.equal(sanitizeUrl(''), '');
  assert.equal(sanitizeUrl('not a url'), '[unparseable-url]');
});
