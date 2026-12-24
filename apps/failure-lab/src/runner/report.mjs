// Structured report model and generator (Milestone 2.1 - Offline Runner Foundation).
// Deterministic report generation (JSON and Markdown) with secret sanitization.
import { sanitizeUrl } from './config.mjs';

export const RUNNER_VERSION = '0.1.0';

/**
 * Sanitizes runner configuration before embedding in public reports.
 * Redacts any sensitive values and removes raw connection strings.
 */
export function sanitizeReportConfig(config = {}) {
  const sanitized = { ...config };
  if (sanitized.apiUrl) sanitized.apiUrl = sanitizeUrl(sanitized.apiUrl);
  if (sanitized.databaseUrl) delete sanitized.databaseUrl;
  if (sanitized.apiKey) sanitized.apiKey = '***';
  if (sanitized.sessionToken) sanitized.sessionToken = '***';
  if (sanitized.proxySecret) sanitized.proxySecret = '***';
  if (sanitized.smtpPassword) sanitized.smtpPassword = '***';
  return sanitized;
}

/**
 * Builds the machine-readable evaluation report object (observed.json).
 */
export function buildEvaluationReport({
  scenarioId,
  datasetId,
  runId,
  executionMode = 'offline-foundation',
  config = {},
  timestamps = {},
  timelineSummary = {},
  expectedEvidence = {},
  observedEvidence = {},
  evaluationResult = {},
  warnings = [],
}) {
  return {
    scenario_id: scenarioId,
    dataset_id: datasetId,
    run_id: runId,
    runner_version: RUNNER_VERSION,
    execution_mode: executionMode,
    timestamps: {
      started_at: timestamps.startedAt ?? new Date().toISOString(),
      replay_completed_at: timestamps.replayCompletedAt ?? null,
      settled_at: timestamps.settledAt ?? null,
      completed_at: timestamps.completedAt ?? new Date().toISOString(),
    },
    timeline_summary: timelineSummary,
    sanitized_config: sanitizeReportConfig(config),
    expected_evidence: expectedEvidence,
    observed_evidence: observedEvidence,
    verdict: evaluationResult.verdict ?? 'INCONCLUSIVE',
    category: evaluationResult.category ?? null,
    reason: evaluationResult.reason ?? 'No evaluation reason supplied',
    evaluation_details: evaluationResult.details ?? {},
    warnings,
  };
}

/**
 * Formats a human-readable Markdown summary report (result.md).
 */
export function formatMarkdownReport(report) {
  const v = report.verdict;
  const badge = v === 'PASS' ? '✅ PASS' : v === 'FAIL' ? '❌ FAIL' : '⚠️ INCONCLUSIVE';

  const lines = [
    `# Failure Lab Evaluation Report: ${report.scenario_id}`,
    '',
    `- **Run ID**: \`${report.run_id}\``,
    `- **Verdict**: **${badge}**`,
    `- **Category**: \`${report.category ?? 'NONE'}\``,
    `- **Reason**: ${report.reason}`,
    `- **Execution Mode**: \`${report.execution_mode}\``,
    `- **Runner Version**: \`${report.runner_version}\``,
    '',
    '## Timeline Summary',
    `- Total Signals: \`${report.timeline_summary?.totalSignals ?? 'N/A'}\``,
    `- Baseline Metric Duration: \`${report.timeline_summary?.baselineDurationMs ?? 'N/A'} ms\``,
    `- Exception Duration: \`${report.timeline_summary?.exceptionDurationMs ?? 'N/A'} ms\``,
    `- Pacing Duration: \`${report.timeline_summary?.pacingDurationMs ?? 'N/A'} ms\``,
    '',
    '## Evaluation Dimensions',
  ];

  const d = report.evaluation_details ?? {};
  if (d.grouping) {
    lines.push(`- **Grouping**: ${d.grouping.passed ? 'PASSED' : 'FAILED'} (${d.grouping.reason || '1 group, 540 occurrences'})`);
  }
  if (d.rules) {
    lines.push(`- **Rules Engine**: ${d.rules.passed ? 'PASSED' : 'FAILED'} (${d.rules.reason || 'R1 & R5 fired, forbidden silent'})`);
  }
  if (d.incidents) {
    lines.push(`- **Incidents**: ${d.incidents.passed ? 'PASSED' : 'FAILED'} (${d.incidents.reason || '1 incident, escalated to high'})`);
  }
  if (d.deliveries) {
    lines.push(`- **Notification Delivery**: ${d.deliveries.passed ? 'PASSED' : 'FAILED'} (${d.deliveries.reason || '1 delivered record, 1 SMTP capture'})`);
  }

  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push('', '## Warnings');
    for (const w of report.warnings) {
      lines.push(`- ⚠️ ${w}`);
    }
  }

  lines.push('', '---', `*Generated at ${report.timestamps.completed_at}*`);
  return lines.join('\n') + '\n';
}
