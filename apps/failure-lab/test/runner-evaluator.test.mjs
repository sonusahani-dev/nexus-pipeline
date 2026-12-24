// Comprehensive unit tests for offline evaluation primitives (Milestone 2.1 Evaluator Corrections).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateGrouping,
  evaluateRules,
  evaluateIncidents,
  evaluateDeliveries,
  evaluateScenario3,
  matchesRule,
  extractEmailAddress,
  EVALUATION_VERDICTS,
  FAILURE_CATEGORIES,
} from '../src/runner/evaluator.mjs';

function createValidScenario3Fixture() {
  const expectedLabels = {
    expected_groups: [{ type: 'TypeError', service: 'user-service' }],
    expected_occurrence_count: 540,
    expected_rule_firings: [{ rule: 'R1' }, { rule: 'R5' }],
    forbidden_rule_firings: ['R2', 'R3', 'R4', 'R6'],
    expected_incidents: [{ service: 'user-service', severity: 'high' }],
    expected_recipient: 'oncall@example.com',
  };

  const observed = {
    errorGroups: [
      {
        id: 'grp_001',
        type: 'TypeError',
        service: 'user-service',
        occurrenceCount: 540,
      },
    ],
    firings: [
      { rule_id: 'R5', rule_name: 'lab-new-error-group', incident_id: 'inc_001' },
      { rule_id: 'R1', rule_name: 'lab-error-count', incident_id: 'inc_001' },
    ],
    incidents: [
      {
        id: 'inc_001',
        number: 1,
        service: 'user-service',
        severity: 'high',
        status: 'open',
        events: [
          { kind: 'severity_changed', data: { from: 'medium', to: 'high', by: 'rule' } },
        ],
      },
    ],
    deliveries: [
      {
        id: 'del_001',
        event_type: 'incident.created',
        state: 'delivered',
        attempts: 1,
        sent_at: '2026-11-21T00:02:05.000Z',
      },
    ],
    smtpMessages: [
      {
        id: 'msg_001',
        to: ['oncall@example.com'],
        headers: {
          to: 'oncall@example.com',
          subject: '[NEXUS] high incident #1 opened: Elevated 5xx Rate on user-service',
        },
      },
    ],
  };

  return { expectedLabels, observed };
}

// --- Grouping Evaluation Tests ---

test('evaluator: normal successful PASS path for grouping', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  const res = evaluateGrouping(expectedLabels, observed);
  assert.equal(res.passed, true);
  assert.equal(res.verdict, EVALUATION_VERDICTS.PASS);
});

test('evaluator: missing occurrenceCount never produces PASS', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  delete observed.errorGroups[0].occurrenceCount;

  // Without settle timeout: INCONCLUSIVE / INSUFFICIENT_EVIDENCE
  const res1 = evaluateGrouping(expectedLabels, observed);
  assert.equal(res1.passed, false);
  assert.equal(res1.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(res1.category, FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE);
  assert.match(res1.reason, /Missing or non-numeric occurrenceCount/);

  // Non-numeric occurrenceCount
  observed.errorGroups[0].occurrenceCount = '540';
  const res2 = evaluateGrouping(expectedLabels, observed);
  assert.equal(res2.passed, false);
  assert.equal(res2.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(res2.category, FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE);

  // With settle timeout: INCONCLUSIVE / SETTLE_TIMEOUT
  delete observed.errorGroups[0].occurrenceCount;
  observed.settleTimedOut = true;
  const res3 = evaluateGrouping(expectedLabels, observed);
  assert.equal(res3.passed, false);
  assert.equal(res3.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(res3.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
});

test('evaluator: incorrect occurrenceCount produces FAIL on completion, INCONCLUSIVE on settle timeout', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.errorGroups[0].occurrenceCount = 539;

  const resFail = evaluateGrouping(expectedLabels, observed);
  assert.equal(resFail.passed, false);
  assert.equal(resFail.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(resFail.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(resFail.reason, /Incomplete event ingestion.*expected 540/);

  observed.settleTimedOut = true;
  const resTimeout = evaluateGrouping(expectedLabels, observed);
  assert.equal(resTimeout.passed, false);
  assert.equal(resTimeout.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resTimeout.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
  assert.match(resTimeout.reason, /Processing settle timeout/);
});

test('evaluator: grouping over-split produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.errorGroups.push({ id: 'grp_002', type: 'TypeError', occurrenceCount: 1 });

  const res = evaluateGrouping(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /over-split/);
});

// --- Rules Evaluation Tests ---

test('evaluator: matchesRule supports codes, canonical names, and UUID mapping', () => {
  const mapping = { R1: 'uuid-r1-550e', R5: 'uuid-r5-660f' };

  // Human code match
  assert.equal(matchesRule({ rule_id: 'R1' }, 'R1'), true);
  assert.equal(matchesRule({ ruleId: 'R5' }, 'R5'), true);
  assert.equal(matchesRule({ rule: 'R1' }, 'R1'), true);

  // Canonical name match
  assert.equal(matchesRule({ rule_name: 'lab-error-count' }, 'R1'), true);
  assert.equal(matchesRule({ ruleName: 'lab-new-error-group' }, 'R5'), true);
  assert.equal(matchesRule({ rule_name: 'lab-pool-utilization' }, 'R2'), true);

  // UUID mapping match
  assert.equal(matchesRule({ rule_id: 'uuid-r1-550e' }, 'R1', mapping), true);
  assert.equal(matchesRule({ rule_id: 'uuid-r5-660f' }, 'R5', mapping), true);

  // Rejects undefined or empty identifiers
  assert.equal(matchesRule({}, 'R1'), false);
  assert.equal(matchesRule({ rule_id: '', rule_name: '' }, 'R1'), false);
  assert.equal(matchesRule(null, 'R1'), false);
});

test('evaluator: missing expected rule evidence produces FAIL on completion, INCONCLUSIVE on settle timeout', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // Keep only R5, omit R1
  observed.firings = [{ rule_id: 'R5', rule_name: 'lab-new-error-group' }];

  const res = evaluateRules(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /Expected rule R1 did not fire/);

  observed.settleTimedOut = true;
  const resTimeout = evaluateRules(expectedLabels, observed);
  assert.equal(resTimeout.passed, false);
  assert.equal(resTimeout.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resTimeout.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
  assert.match(resTimeout.reason, /Settle timed out before rule R1 fired/);
});

test('evaluator: forbidden rule firing produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.firings.push({ rule_id: 'R2', rule_name: 'lab-pool-utilization' });

  const res = evaluateRules(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /Forbidden rule fired: R2/);
});

// --- Incident Evaluation Tests ---

test('evaluator: missing incident evidence produces FAIL on completion, INCONCLUSIVE on settle timeout', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.incidents = [];

  const res = evaluateIncidents(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /No incident was created/);

  observed.settleTimedOut = true;
  const resTimeout = evaluateIncidents(expectedLabels, observed);
  assert.equal(resTimeout.passed, false);
  assert.equal(resTimeout.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resTimeout.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
  assert.match(resTimeout.reason, /Settle timed out before incident was created/);
});

test('evaluator: incorrect incident severity produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.incidents[0].severity = 'medium';

  const res = evaluateIncidents(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /Incident severity escalation failure.*expected high, got medium/);
});

test('evaluator: incident escalation transition verification when evidence is available', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();

  // Valid escalation (medium -> high) passes
  const validRes = evaluateIncidents(expectedLabels, observed);
  assert.equal(validRes.passed, true);
});

// --- Regression Tests (Correction 1: Incident Escalation Evidence) ---

test('evaluator regression: non-empty incident events without severity_changed produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // Events present, but no severity_changed event
  observed.incidents[0].events = [
    { kind: 'incident.created', data: { initial: 'medium' } },
    { kind: 'comment_added', data: { note: 'investigating' } },
  ];

  const res = evaluateIncidents(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /missing required severity_changed escalation event/);
});

test('evaluator regression: incorrect medium-to-high transition produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // from 'low' instead of 'medium'
  observed.incidents[0].events = [
    { kind: 'severity_changed', data: { from: 'low', to: 'high' } },
  ];

  const resLow = evaluateIncidents(expectedLabels, observed);
  assert.equal(resLow.passed, false);
  assert.equal(resLow.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(resLow.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(resLow.reason, /Incident severity transition invalid: expected medium-to-high, got low-to-high/);

  // to 'critical' instead of 'high'
  observed.incidents[0].events = [
    { kind: 'severity_changed', data: { from: 'medium', to: 'critical' } },
  ];
  const resCrit = evaluateIncidents(expectedLabels, observed);
  assert.equal(resCrit.passed, false);
  assert.equal(resCrit.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(resCrit.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(resCrit.reason, /Incident severity transition invalid: expected medium-to-high, got medium-to-critical/);
});

test('evaluator regression: missing timeline evidence produces INCONCLUSIVE with INSUFFICIENT_EVIDENCE or SETTLE_TIMEOUT', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // Entirely missing events array
  delete observed.incidents[0].events;

  const resMissing = evaluateIncidents(expectedLabels, observed);
  assert.equal(resMissing.passed, false);
  assert.equal(resMissing.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resMissing.category, FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE);
  assert.match(resMissing.reason, /Missing incident timeline events/);

  // Empty events array
  observed.incidents[0].events = [];
  const resEmpty = evaluateIncidents(expectedLabels, observed);
  assert.equal(resEmpty.passed, false);
  assert.equal(resEmpty.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resEmpty.category, FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE);

  // Settle timeout with missing events
  observed.settleTimedOut = true;
  const resTimeout = evaluateIncidents(expectedLabels, observed);
  assert.equal(resTimeout.passed, false);
  assert.equal(resTimeout.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(resTimeout.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
});

// --- Delivery Evaluation Tests ---

test('evaluator: missing delivery record produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.deliveries = [];

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /No incident.created delivery record/);
});

test('evaluator: duplicate delivery records produce FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.deliveries.push({
    id: 'del_002',
    event_type: 'incident.created',
    state: 'delivered',
    attempts: 1,
    sent_at: '2026-11-21T00:02:06.000Z',
  });

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /Duplicate delivery records created: expected 1, found 2/);
});

test('evaluator: terminal delivery failure produces DELIVERY_INFRASTRUCTURE_FAILURE / FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.deliveries = [
    {
      id: 'del_001',
      event_type: 'incident.created',
      state: 'failed',
      last_error: 'ETIMEDOUT',
    },
  ];

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.DELIVERY_INFRASTRUCTURE_FAILURE);
  assert.match(res.reason, /terminal failed state.*ETIMEDOUT/);
});

test('evaluator: missing SMTP recipient produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.smtpMessages[0].to = [];
  delete observed.smtpMessages[0].headers.to;

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /missing or malformed recipient/);
});

test('evaluator: missing SMTP subject produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  delete observed.smtpMessages[0].headers.subject;

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /missing subject header/);
});

test('evaluator: incorrect SMTP subject format produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.smtpMessages[0].headers.subject = 'Random greeting message';

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /did not match expected incident format/);
});

test('evaluator: multiple SMTP captures produce SCENARIO_FAILURE / FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.smtpMessages.push({
    id: 'msg_002',
    to: ['oncall@example.com'],
    headers: {
      to: 'oncall@example.com',
      subject: '[NEXUS] high incident #1 opened: retry',
    },
  });

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.SCENARIO_FAILURE);
  assert.match(res.reason, /Multiple SMTP captures observed \(2\)/);
});

test('evaluator: settle timeout with pending delivery produces INCONCLUSIVE / SETTLE_TIMEOUT', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.deliveries[0].state = 'sending';
  observed.settleTimedOut = true;

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(res.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
  assert.match(res.reason, /Settle timed out while notification delivery remained in queued or sending state/);
});

// --- Regression Tests (Correction 2: Exact SMTP Recipient Matching) ---

test('evaluator regression: exact SMTP recipient matching accepts exact and display-header format', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  assert.equal(extractEmailAddress('oncall@example.com'), 'oncall@example.com');
  assert.equal(extractEmailAddress('Incident Team <oncall@example.com>'), 'oncall@example.com');
  assert.equal(extractEmailAddress('  <ONCALL@EXAMPLE.COM>  '), 'oncall@example.com');
  assert.equal(extractEmailAddress('not an email'), null);

  // Exact matching passes
  const resExact = evaluateDeliveries(expectedLabels, observed);
  assert.equal(resExact.passed, true);
  assert.equal(resExact.verdict, EVALUATION_VERDICTS.PASS);

  // Display-header recipient passes
  observed.smtpMessages[0].headers.to = 'Incident Responder <oncall@example.com>';
  delete observed.smtpMessages[0].to;
  const resDisplay = evaluateDeliveries(expectedLabels, observed);
  assert.equal(resDisplay.passed, true);
  assert.equal(resDisplay.verdict, EVALUATION_VERDICTS.PASS);
});

test('evaluator regression: superset and substring recipient is strictly rejected', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();

  // Superset recipient: not-oncall@example.com must NOT match oncall@example.com
  observed.smtpMessages[0].to = ['not-oncall@example.com'];
  observed.smtpMessages[0].headers.to = 'not-oncall@example.com';

  const resSuperset = evaluateDeliveries(expectedLabels, observed);
  assert.equal(resSuperset.passed, false);
  assert.equal(resSuperset.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(resSuperset.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(resSuperset.reason, /SMTP recipient mismatch: expected exact "oncall@example.com", got "not-oncall@example.com"/);

  // Suffix extension: oncall@example.com.evil.com must NOT match oncall@example.com
  observed.smtpMessages[0].to = ['oncall@example.com.evil.com'];
  observed.smtpMessages[0].headers.to = 'oncall@example.com.evil.com';

  const resExtension = evaluateDeliveries(expectedLabels, observed);
  assert.equal(resExtension.passed, false);
  assert.equal(resExtension.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(resExtension.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(resExtension.reason, /SMTP recipient mismatch/);
});

// --- Regression Tests (Correction 3: SMTP Subject & Incident Identity) ---

test('evaluator regression: correct incident number in SMTP subject matches observed incident number', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.incidents[0].number = 42;
  observed.smtpMessages[0].headers.subject = '[NEXUS] high incident #42 opened: Elevated 5xx Rate';

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, true);
  assert.equal(res.verdict, EVALUATION_VERDICTS.PASS);
});

test('evaluator regression: unrelated incident number in SMTP subject produces FAIL', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.incidents[0].number = 1;
  // Subject references incident #999 instead of #1
  observed.smtpMessages[0].headers.subject = '[NEXUS] high incident #999 opened: Elevated 5xx Rate';

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.FAIL);
  assert.equal(res.category, FAILURE_CATEGORIES.PRODUCT_DEFECT);
  assert.match(res.reason, /SMTP subject incident identity mismatch: expected #1, got #999/);
});

test('evaluator regression: missing incident identity evidence produces INCONCLUSIVE', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // Strip number from observed incident and omit expected_subject
  delete observed.incidents[0].number;
  delete expectedLabels.expected_subject;

  const res = evaluateDeliveries(expectedLabels, observed);
  assert.equal(res.passed, false);
  assert.equal(res.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(res.category, FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE);
  assert.match(res.reason, /Cannot establish incident identity in SMTP subject/);
});

// --- Overall Evaluation Tests ---

test('evaluator: combined FAIL and INCONCLUSIVE results produce overall FAIL and preserves all reasons', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  // Fail rules engine
  observed.firings.push({ rule_id: 'R2', rule_name: 'lab-pool-utilization' });
  // Inconclusive grouping (e.g. timeout with partial occurrences)
  observed.errorGroups[0].occurrenceCount = 500;
  observed.settleTimedOut = true;

  const full = evaluateScenario3(expectedLabels, observed);
  assert.equal(full.verdict, EVALUATION_VERDICTS.FAIL);
  // Preserves all failure categories and reasons
  assert.ok(full.categories.includes(FAILURE_CATEGORIES.PRODUCT_DEFECT));
  assert.match(full.reason, /Forbidden rule fired: R2/);
  assert.equal(typeof full.details.grouping, 'object');
  assert.equal(typeof full.details.rules, 'object');
  assert.equal(typeof full.details.incidents, 'object');
  assert.equal(typeof full.details.deliveries, 'object');
});

test('evaluator: all inconclusive results produce overall INCONCLUSIVE', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  observed.errorGroups[0].occurrenceCount = 500;
  observed.settleTimedOut = true;

  const full = evaluateScenario3(expectedLabels, observed);
  assert.equal(full.verdict, EVALUATION_VERDICTS.INCONCLUSIVE);
  assert.equal(full.category, FAILURE_CATEGORIES.SETTLE_TIMEOUT);
  assert.match(full.reason, /Processing settle timeout/);
});

test('evaluator: full PASS path verifies all dimensions with no errors', () => {
  const { expectedLabels, observed } = createValidScenario3Fixture();
  const full = evaluateScenario3(expectedLabels, observed);

  assert.equal(full.verdict, EVALUATION_VERDICTS.PASS);
  assert.equal(full.category, null);
  assert.equal(full.categories.length, 0);
  assert.equal(full.details.grouping.passed, true);
  assert.equal(full.details.rules.passed, true);
  assert.equal(full.details.incidents.passed, true);
  assert.equal(full.details.deliveries.passed, true);
});
