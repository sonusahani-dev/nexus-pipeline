// Unit tests for report generation and sanitization (Milestone 2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeReportConfig,
  buildEvaluationReport,
  formatMarkdownReport,
  RUNNER_VERSION,
} from '../src/runner/report.mjs';

test('runner-report: sanitizeReportConfig redacts all credentials and URLs', () => {
  const rawConfig = {
    apiUrl: 'http://user:secret123@127.0.0.1:3001/base',
    databaseUrl: 'postgresql://postgres:pass@localhost:5432/nexus_lab_1234',
    apiKey: 'sk-lab-super-secret-key',
    sessionToken: 'sess_abc123xyz',
    proxySecret: 'proxy_sec_456',
    smtpPassword: 'smtp_password_789',
    scenarioId: 'elevated-500s',
    seed: 42,
  };

  const sanitized = sanitizeReportConfig(rawConfig);

  // URL credentials masked
  assert.equal(sanitized.apiUrl, 'http://***:***@127.0.0.1:3001/base');
  // Raw database connection string deleted entirely
  assert.equal(sanitized.databaseUrl, undefined);
  // Secrets masked
  assert.equal(sanitized.apiKey, '***');
  assert.equal(sanitized.sessionToken, '***');
  assert.equal(sanitized.proxySecret, '***');
  assert.equal(sanitized.smtpPassword, '***');
  // Public configs preserved
  assert.equal(sanitized.scenarioId, 'elevated-500s');
  assert.equal(sanitized.seed, 42);
});

test('runner-report: buildEvaluationReport constructs structured JSON report', () => {
  const report = buildEvaluationReport({
    scenarioId: 'elevated-500s',
    datasetId: 'dataset-s3-42-L0',
    runId: 'run-001-test',
    executionMode: 'offline-foundation',
    config: {
      apiUrl: 'http://admin:pwd@127.0.0.1:3001',
      databaseUrl: 'postgresql://...',
    },
    timestamps: {
      startedAt: '2026-11-21T00:00:00.000Z',
      replayCompletedAt: '2026-11-21T00:05:00.000Z',
      settledAt: '2026-11-21T00:05:15.000Z',
      completedAt: '2026-11-21T00:05:16.000Z',
    },
    timelineSummary: {
      totalSignals: 570,
      baselineDurationMs: 120_000,
      exceptionDurationMs: 180_000,
      pacingDurationMs: 300_000,
    },
    expectedEvidence: { ruleIds: ['R1', 'R5'] },
    observedEvidence: { firings: 2 },
    evaluationResult: {
      verdict: 'PASS',
      category: null,
      reason: 'All criteria passed',
      details: {
        grouping: { passed: true, reason: '1 group, 540 occurrences' },
        rules: { passed: true, reason: 'R1 & R5 fired' },
        incidents: { passed: true, reason: '1 incident, high severity' },
        deliveries: { passed: true, reason: '1 delivered, 1 SMTP capture' },
      },
    },
    warnings: ['Simulated run in offline mode'],
  });

  assert.equal(report.scenario_id, 'elevated-500s');
  assert.equal(report.dataset_id, 'dataset-s3-42-L0');
  assert.equal(report.run_id, 'run-001-test');
  assert.equal(report.runner_version, RUNNER_VERSION);
  assert.equal(report.verdict, 'PASS');
  assert.equal(report.sanitized_config.databaseUrl, undefined);
  assert.equal(report.sanitized_config.apiUrl, 'http://***:***@127.0.0.1:3001/');
  assert.equal(report.warnings.length, 1);
});

test('runner-report: formatMarkdownReport produces human-readable markdown with badges and dimensions', () => {
  const report = buildEvaluationReport({
    scenarioId: 'elevated-500s',
    datasetId: 'dataset-s3-42-L0',
    runId: 'run-001-test',
    timestamps: { completedAt: '2026-11-21T00:05:16.000Z' },
    timelineSummary: { totalSignals: 570 },
    evaluationResult: {
      verdict: 'PASS',
      reason: 'All Scenario 3 criteria verified successfully',
      details: {
        grouping: { passed: true },
        rules: { passed: true },
        incidents: { passed: true },
        deliveries: { passed: true },
      },
    },
    warnings: ['Test warning notice'],
  });

  const md = formatMarkdownReport(report);

  assert.match(md, /# Failure Lab Evaluation Report: elevated-500s/);
  assert.match(md, /Verdict.*✅ PASS/);
  assert.match(md, /Total Signals.*570/);
  assert.match(md, /- \*\*Grouping\*\*: PASSED/);
  assert.match(md, /- \*\*Rules Engine\*\*: PASSED/);
  assert.match(md, /- \*\*Incidents\*\*: PASSED/);
  assert.match(md, /- \*\*Notification Delivery\*\*: PASSED/);
  assert.match(md, /⚠️ Test warning notice/);
  assert.match(md, /Generated at 2026-11-21T00:05:16.000Z/);
});
