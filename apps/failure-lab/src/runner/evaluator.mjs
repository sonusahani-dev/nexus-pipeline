// Offline PASS / FAIL / INCONCLUSIVE evaluation primitives (Milestone 2.1 - Evaluator Corrections).
// Pure evaluation logic; consumes expected labels and observed evidence fixtures.

export const EVALUATION_VERDICTS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  INCONCLUSIVE: 'INCONCLUSIVE',
});

export const FAILURE_CATEGORIES = Object.freeze({
  PRODUCT_DEFECT: 'PRODUCT_DEFECT',
  SCENARIO_FAILURE: 'SCENARIO_FAILURE',
  DELIVERY_INFRASTRUCTURE_FAILURE: 'DELIVERY_INFRASTRUCTURE_FAILURE',
  SETTLE_TIMEOUT: 'SETTLE_TIMEOUT',
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
});

export const LAB_RULE_METADATA = Object.freeze({
  R1: Object.freeze({ id: 'R1', name: 'lab-error-count', severity: 'high' }),
  R2: Object.freeze({ id: 'R2', name: 'lab-pool-utilization', severity: 'high' }),
  R3: Object.freeze({ id: 'R3', name: 'lab-upstream-p95', severity: 'medium' }),
  R4: Object.freeze({ id: 'R4', name: 'lab-deployment-failed', severity: 'critical' }),
  R5: Object.freeze({ id: 'R5', name: 'lab-new-error-group', severity: 'medium' }),
  R6: Object.freeze({ id: 'R6', name: 'lab-queue-age', severity: 'high' }),
});

/**
 * Extracts and normalizes an email address from an address string or RFC 5322 display header
 * (e.g. 'oncall@example.com', 'Incident Oncall <oncall@example.com>').
 */
export function extractEmailAddress(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bracketMatch = /<([^>]+)>/.exec(trimmed);
  const candidate = (bracketMatch ? bracketMatch[1] : trimmed).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Checks if a rule firing matches a target lab rule (e.g. 'R1', 'R5').
 * Matches against human code ('R1'), canonical name ('lab-error-count'),
 * or mapped database UUID in ruleMapping.
 * Prevents false positives from empty or undefined identifiers.
 */
export function matchesRule(firing, targetRuleCode, ruleMapping = {}) {
  if (!firing || typeof firing !== 'object' || !targetRuleCode) return false;
  const targetCode = String(targetRuleCode).trim().toUpperCase();
  const canonicalName = LAB_RULE_METADATA[targetCode]?.name?.toLowerCase();
  const mappedId = ruleMapping[targetCode] || ruleMapping[targetRuleCode];

  const fRule = firing.rule ? String(firing.rule).trim() : null;
  const fRuleId = (firing.rule_id ?? firing.ruleId) ? String(firing.rule_id ?? firing.ruleId).trim() : null;
  const fRuleName = (firing.rule_name ?? firing.ruleName) ? String(firing.rule_name ?? firing.ruleName).trim() : null;

  if (fRule && fRule.toUpperCase() === targetCode) return true;
  if (fRuleId && fRuleId.toUpperCase() === targetCode) return true;
  if (fRuleName && fRuleName.toUpperCase() === targetCode) return true;

  if (canonicalName && fRuleName && fRuleName.toLowerCase() === canonicalName) return true;
  if (mappedId && fRuleId && fRuleId.toLowerCase() === String(mappedId).trim().toLowerCase()) return true;

  return false;
}

/**
 * Evaluates error grouping evidence.
 * Expected for Scenario 3: exactly 1 group for user-service with TypeError and occurrenceCount 540.
 */
export function evaluateGrouping(expectedLabels, observed) {
  const groups = observed?.errorGroups ?? [];
  const checks = [];

  if (groups.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before error groups were created',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'No error groups were created',
    };
  }

  if (groups.length > 1) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Grouping regression: expected 1 group, got ${groups.length} (over-split)`,
      groups,
    };
  }

  const g = groups[0];
  const expectedGroup = expectedLabels?.expected_groups?.[0];
  const expectedType = expectedGroup?.type ?? (expectedGroup?.key ? expectedGroup.key.split('/')[1] : 'TypeError');

  if (expectedType && g.type !== expectedType) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Error group type mismatch: expected ${expectedType}, got ${g.type}`,
    };
  }

  const expectedService = expectedGroup?.service ?? (expectedGroup?.key ? expectedGroup.key.split('/')[0] : 'user-service');
  const actualService = g.service ?? g.service_name ?? g.serviceName;
  if (expectedService && actualService && actualService !== expectedService) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Error group service mismatch: expected ${expectedService}, got ${actualService}`,
    };
  }

  // Occurrence count verification (must process all 540 exceptions).
  // Missing occurrence count must never produce PASS.
  if (typeof g.occurrenceCount !== 'number' || !Number.isFinite(g.occurrenceCount)) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before error group occurrenceCount was recorded',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
      category: FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE,
      reason: 'Missing or non-numeric occurrenceCount in error group evidence',
    };
  }

  const expectedCount = expectedLabels?.expected_occurrence_count ?? 540;
  if (g.occurrenceCount !== expectedCount) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: `Processing settle timeout: occurrenceCount reached ${g.occurrenceCount}/${expectedCount}`,
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Incomplete event ingestion: occurrenceCount is ${g.occurrenceCount}, expected ${expectedCount}`,
    };
  }

  checks.push(`Occurrence count reached exactly ${expectedCount}`);
  return { passed: true, verdict: EVALUATION_VERDICTS.PASS, group: g, checks };
}

/**
 * Evaluates rule firing evidence.
 * Expected for Scenario 3: R5 and R1 must fire; R2, R3, R4, R6 must NOT fire.
 */
export function evaluateRules(expectedLabels, observed) {
  const firings = observed?.firings ?? [];
  const ruleMapping = observed?.ruleMapping ?? expectedLabels?.rule_mapping ?? {};

  // Check if zero firings observed
  if (firings.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before any rules fired',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'No rules fired; expected R1 and R5 firings',
    };
  }

  // 1. Check forbidden rule firings
  const forbidden = expectedLabels?.forbidden_rule_firings ?? ['R2', 'R3', 'R4', 'R6'];
  for (const forbiddenRule of forbidden) {
    for (const f of firings) {
      if (matchesRule(f, forbiddenRule, ruleMapping)) {
        return {
          passed: false,
          verdict: EVALUATION_VERDICTS.FAIL,
          category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
          reason: `Forbidden rule fired: ${forbiddenRule}`,
        };
      }
    }
  }

  // 2. Check expected rule firings (R1 and R5)
  const expectedRules = expectedLabels?.expected_rule_firings ?? [{ rule: 'R5' }, { rule: 'R1' }];
  for (const exp of expectedRules) {
    const targetCode = typeof exp === 'string' ? exp : exp.rule;
    const hasFired = firings.some((f) => matchesRule(f, targetCode, ruleMapping));
    if (!hasFired) {
      if (observed?.settleTimedOut) {
        return {
          passed: false,
          verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
          category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
          reason: `Settle timed out before rule ${targetCode} fired`,
        };
      }
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.FAIL,
        category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
        reason: `Expected rule ${targetCode} did not fire`,
      };
    }
  }

  return { passed: true, verdict: EVALUATION_VERDICTS.PASS, firingsCount: firings.length };
}

/**
 * Evaluates incident lifecycle and escalation evidence.
 * Expected for Scenario 3: Exactly 1 incident on user-service, severity escalated from medium to high.
 */
export function evaluateIncidents(expectedLabels, observed) {
  const incidents = observed?.incidents ?? [];

  if (incidents.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before incident was created',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'No incident was created',
    };
  }

  if (incidents.length > 1) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Correlation failure: expected 1 incident, got ${incidents.length}`,
      incidents,
    };
  }

  const inc = incidents[0];
  const expectedInc = expectedLabels?.expected_incidents?.[0];
  const expectedService = expectedInc?.service ?? 'user-service';
  const expectedSeverity = expectedInc?.severity ?? 'high';

  const actualService = inc.service ?? inc.service_name ?? inc.serviceName;
  if (!actualService) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Incident evidence is missing service information',
    };
  }
  if (expectedService && actualService !== expectedService) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Incident service mismatch: expected ${expectedService}, got ${actualService}`,
    };
  }

  if (!inc.severity) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Incident evidence is missing severity',
    };
  }
  if (inc.severity !== expectedSeverity) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Incident severity escalation failure: expected ${expectedSeverity}, got ${inc.severity}`,
    };
  }

  // Where escalation evidence is required, verify the medium-to-high transition.
  // Scenario 3 requires escalation from initial creation (R5, medium) to escalated (R1 attach, high).
  const events = inc.events ?? observed?.incidentEvents ?? inc.timeline;
  if (!events || !Array.isArray(events) || events.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before incident escalation timeline evidence was recorded',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
      category: FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE,
      reason: 'Missing incident timeline events to verify required medium-to-high escalation',
    };
  }

  // Events array is non-empty: require a valid severity_changed event
  const sevEvent = events.find((e) => e.kind === 'severity_changed');
  if (!sevEvent) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Incident events missing required severity_changed escalation event',
    };
  }

  const from = sevEvent.data?.from;
  const to = sevEvent.data?.to;
  if (from !== 'medium' || to !== 'high') {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Incident severity transition invalid: expected medium-to-high, got ${from}-to-${to}`,
    };
  }

  return { passed: true, verdict: EVALUATION_VERDICTS.PASS, incident: inc };
}

/**
 * Evaluates notification delivery evidence.
 *
 * Delivery Concurrency & Semantics:
 * - Transactional claim coordination: Deliveries are claimed from the database
 *   using SELECT ... FOR UPDATE SKIP LOCKED within a transaction that updates
 *   the delivery state to 'sending', increments 'attempts', and sets 'lease_expires_at'.
 * - The claim transaction COMMITS before performing SMTP network I/O.
 * - Stale recovery: If a worker crashes or a network partition exceeds the lease duration,
 *   another worker can recover the expired lease.
 * - Therefore, duplicate concurrent active attempts are possible after lease expiration.
 * - Guarantees: At-least-once SMTP delivery across recoverable crashes and lease expirations.
 *   Database row deduplication (1 row per routed event/channel) does NOT guarantee
 *   exactly-once SMTP delivery at the network boundary.
 */
export function evaluateDeliveries(expectedLabels, observed) {
  const deliveries = observed?.deliveries ?? [];
  const smtpMessages = observed?.smtpMessages ?? [];

  // Check 1: Settle timeout while pending
  if (deliveries.some((d) => d.state === 'queued' || d.state === 'sending') && observed?.settleTimedOut) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
      category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
      reason: 'Settle timed out while notification delivery remained in queued or sending state',
    };
  }

  // Check 2: Terminal failure in database
  const failed = deliveries.filter((d) => d.state === 'failed');
  if (failed.length > 0) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.DELIVERY_INFRASTRUCTURE_FAILURE,
      reason: `Notification delivery reached terminal failed state (code: ${failed[0].last_error || 'failed'})`,
    };
  }

  // Check 3: Duplicate database delivery records (Routing/Dedup defect)
  const createdDeliveries = deliveries.filter((d) => d.event_type === 'incident.created');
  if (createdDeliveries.length > 1) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `Duplicate delivery records created: expected 1, found ${createdDeliveries.length}`,
    };
  }

  // Check 4: Missing delivery record
  if (createdDeliveries.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out without any incident.created delivery record',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'No incident.created delivery record was generated',
    };
  }

  // Check 5: Database record state and attributes
  const d = createdDeliveries[0];
  if (d.state !== 'delivered') {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: `Delivery state is ${d.state}, expected delivered`,
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
      category: FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE,
      reason: `Delivery state is ${d.state}, expected delivered`,
    };
  }
  if (d.attempts !== 1) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.SCENARIO_FAILURE,
      reason: `Delivery required ${d.attempts} attempts in normal run, expected 1`,
    };
  }
  if (!d.sent_at) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Delivery marked delivered but sent_at is missing',
    };
  }

  // Check 6: SMTP Relay capture evidence
  if (smtpMessages.length === 0) {
    if (observed?.settleTimedOut) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
        reason: 'Settle timed out before SMTP message was captured by relay',
      };
    }
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
      category: FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE,
      reason: 'No SMTP message captured by relay',
    };
  }

  if (smtpMessages.length > 1) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.SCENARIO_FAILURE,
      reason: `Multiple SMTP captures observed (${smtpMessages.length}), expected exactly 1`,
    };
  }

  const msg = smtpMessages[0];

  // Recipient resolution and validation
  // msg.to is array of strings (from SMTP RCPT commands)
  // msg.headers.to is string (from DATA header block)
  const rawRecipients = [];
  if (Array.isArray(msg.to)) {
    rawRecipients.push(...msg.to);
  }
  if (msg.headers?.to) {
    rawRecipients.push(...msg.headers.to.split(','));
  }

  const normalizedRecipients = Array.from(
    new Set(rawRecipients.map(extractEmailAddress).filter((addr) => addr !== null))
  );

  if (normalizedRecipients.length === 0) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Captured SMTP message has missing or malformed recipient address',
    };
  }

  const expectedRecipientRaw = expectedLabels?.expected_recipient ?? observed?.expectedRecipient;
  if (expectedRecipientRaw) {
    const expectedNormalized = extractEmailAddress(expectedRecipientRaw);
    if (!expectedNormalized) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.FAIL,
        category: FAILURE_CATEGORIES.SCENARIO_FAILURE,
        reason: `Invalid expected recipient configuration: "${expectedRecipientRaw}"`,
      };
    }

    const exactMatch = normalizedRecipients.some((r) => r === expectedNormalized);
    if (!exactMatch) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.FAIL,
        category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
        reason: `SMTP recipient mismatch: expected exact "${expectedNormalized}", got "${normalizedRecipients.join(', ')}"`,
      };
    }
  }

  // Subject validation
  const subject = msg.headers?.subject;
  if (!subject || !subject.trim()) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: 'Captured SMTP message is missing subject header',
    };
  }

  const expectedSubjectRe = /incident #([0-9]+|[a-z0-9_-]+) opened/i;
  const match = expectedSubjectRe.exec(subject);
  if (!match) {
    return {
      passed: false,
      verdict: EVALUATION_VERDICTS.FAIL,
      category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
      reason: `SMTP subject did not match expected incident format: "${subject}"`,
    };
  }
  const subjectIncidentId = match[1];

  if (expectedLabels?.expected_subject) {
    if (!subject.includes(expectedLabels.expected_subject)) {
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.FAIL,
        category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
        reason: `SMTP subject missing expected text "${expectedLabels.expected_subject}": "${subject}"`,
      };
    }
  } else {
    // When expected_subject is absent, bind to observed incident number/identity
    const observedIncident = observed?.incidents?.[0];
    const expectedNumber = observedIncident?.number;

    if (expectedNumber !== undefined && expectedNumber !== null) {
      if (String(expectedNumber) !== subjectIncidentId) {
        return {
          passed: false,
          verdict: EVALUATION_VERDICTS.FAIL,
          category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
          reason: `SMTP subject incident identity mismatch: expected #${expectedNumber}, got #${subjectIncidentId}`,
        };
      }
    } else {
      if (observed?.settleTimedOut) {
        return {
          passed: false,
          verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
          category: FAILURE_CATEGORIES.SETTLE_TIMEOUT,
          reason: 'Settle timed out before incident identity could be verified in SMTP delivery',
        };
      }
      return {
        passed: false,
        verdict: EVALUATION_VERDICTS.INCONCLUSIVE,
        category: FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE,
        reason: 'Cannot establish incident identity in SMTP subject: missing expected_subject and observed incident number',
      };
    }
  }

  return {
    passed: true,
    verdict: EVALUATION_VERDICTS.PASS,
    delivery: d,
    smtpMessage: msg,
  };
}

/**
 * Master evaluation function combining all dimensions.
 * Produces comprehensive evaluation result.
 */
export function evaluateScenario3(expectedLabels, observed) {
  const grouping = evaluateGrouping(expectedLabels, observed);
  const rules = evaluateRules(expectedLabels, observed);
  const incidents = evaluateIncidents(expectedLabels, observed);
  const deliveries = evaluateDeliveries(expectedLabels, observed);

  const results = { grouping, rules, incidents, deliveries };
  const allPassed = grouping.passed && rules.passed && incidents.passed && deliveries.passed;

  let overallVerdict = EVALUATION_VERDICTS.PASS;
  let primaryReason = 'All Scenario 3 criteria verified successfully';
  let category = null;
  let categories = [];
  let reasons = [];

  if (!allPassed) {
    const failures = Object.values(results).filter((r) => r.verdict === EVALUATION_VERDICTS.FAIL);
    if (failures.length > 0) {
      overallVerdict = EVALUATION_VERDICTS.FAIL;
      categories = Array.from(new Set(failures.map((f) => f.category)));
      category = categories[0];
      reasons = failures.map((f) => `[${f.category}] ${f.reason}`);
      primaryReason = reasons.join('; ');
    } else {
      const inconclusives = Object.values(results).filter((r) => r.verdict === EVALUATION_VERDICTS.INCONCLUSIVE);
      overallVerdict = EVALUATION_VERDICTS.INCONCLUSIVE;
      categories = Array.from(new Set(inconclusives.map((i) => i.category ?? FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE)));
      category = categories[0];
      reasons = inconclusives.map((i) => `[${i.category ?? FAILURE_CATEGORIES.INSUFFICIENT_EVIDENCE}] ${i.reason}`);
      primaryReason = reasons.join('; ');
    }
  }

  return {
    verdict: overallVerdict,
    category,
    categories,
    reason: primaryReason,
    reasons,
    details: results,
  };
}
