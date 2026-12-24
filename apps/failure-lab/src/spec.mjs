// Scenario specification and label validators (skill nexus-failure-lab: "fill every field"; AI-GOVERNANCE 9.1 label file).
// A spec or label that misses a field, references a NEXUS row id, or contains a NEXUS-output field fails here, so labels stay independent of the system under test.
import { LAB_RULE_IDS } from './lab-rules.mjs';

export const SPEC_KINDS = ['positive', 'negative', 'compound'];
export const NOISE_LEVELS = ['L0', 'L1', 'L2'];
export const INCIDENT_SEVERITIES = ['critical', 'high', 'medium', 'low'];
const CITE_KINDS = ['error_group', 'log', 'metric_series', 'deployment', 'rule_firing', 'incident_event'];
const FORBIDDEN_LABEL_KEYS = new Set(['incident_id', 'group_id', 'error_group_id', 'fingerprint', 'observed', 'observed_value', 'firing_id', 'delivery_id', 'nexus_output', 'actual', 'result']);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const nonEmptyArr = (v) => Array.isArray(v) && v.length > 0;

/** Walks a label structure and reports NEXUS-output field names and NEXUS row ids (labels may only describe expectations in plain terms). */
export function labelIndependenceErrors(labels, path = 'labels') {
  const errors = [];
  const walk = (v, p) => {
    if (typeof v === 'string') { if (UUID.test(v)) errors.push(`${p}: contains an id (labels must not reference NEXUS rows)`); return; }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${p}[${i}]`)); return; }
    if (isObj(v)) for (const [k, x] of Object.entries(v)) { if (FORBIDDEN_LABEL_KEYS.has(k)) errors.push(`${p}.${k}: field name implies NEXUS output (labels are hand-written, never derived from observed results)`); walk(x, `${p}.${k}`); }
  };
  walk(labels, path);
  return errors;
}

export function validateLabels(labels) {
  const e = [];
  if (!isObj(labels)) return ['labels: must be an object'];
  if (!nonEmpty(labels.root_cause_category)) e.push('labels.root_cause_category: required');
  if (!Array.isArray(labels.expected_groups)) e.push('labels.expected_groups: required array (may be empty for negatives)');
  if (!Array.isArray(labels.expected_rule_firings)) e.push('labels.expected_rule_firings: required array');
  else labels.expected_rule_firings.forEach((f, i) => {
    if (!LAB_RULE_IDS.includes(f?.rule)) e.push(`labels.expected_rule_firings[${i}].rule: unknown lab rule`);
    if (!Number.isFinite(f?.earliest_offset_s) || !Number.isFinite(f?.latest_offset_s) || f.earliest_offset_s > f.latest_offset_s) e.push(`labels.expected_rule_firings[${i}]: earliest_offset_s <= latest_offset_s required`);
  });
  if (!Array.isArray(labels.forbidden_rule_firings) || labels.forbidden_rule_firings.some((r) => !LAB_RULE_IDS.includes(r))) e.push('labels.forbidden_rule_firings: array of lab rule ids required');
  if (!Array.isArray(labels.expected_incidents)) e.push('labels.expected_incidents: required array (empty for negatives)');
  else labels.expected_incidents.forEach((x, i) => {
    if (!nonEmpty(x?.service)) e.push(`labels.expected_incidents[${i}].service: required`);
    if (!INCIDENT_SEVERITIES.includes(x?.severity)) e.push(`labels.expected_incidents[${i}].severity: one of ${INCIDENT_SEVERITIES.join(', ')}`);
    if (!Number.isInteger(x?.count) || x.count < 1) e.push(`labels.expected_incidents[${i}].count: integer >= 1`);
    if (!Array.isArray(x?.must_attach) || !Array.isArray(x?.must_not_attach)) e.push(`labels.expected_incidents[${i}]: must_attach and must_not_attach arrays required`);
  });
  if (!Array.isArray(labels.expected_notifications)) e.push('labels.expected_notifications: required array');
  else labels.expected_notifications.forEach((n, i) => { if (n?.channel !== 'email') e.push(`labels.expected_notifications[${i}].channel: only "email" in the first baseline (loopback webhook scoring is excluded by owner decision)`); });
  if (!Array.isArray(labels.must_cite)) e.push('labels.must_cite: required array');
  else labels.must_cite.forEach((c, i) => { if (!CITE_KINDS.includes(c?.kind) || !nonEmpty(c?.source)) e.push(`labels.must_cite[${i}]: kind (${CITE_KINDS.join('|')}) and source required`); });
  if (!Array.isArray(labels.must_not_assert)) e.push('labels.must_not_assert: required array');
  if (!Array.isArray(labels.adversarial_strings)) e.push('labels.adversarial_strings: required array');
  return [...e, ...labelIndependenceErrors(labels)];
}

export function validateScenarioSpec(spec) {
  const e = [];
  if (!isObj(spec)) return ['spec: must be an object'];
  if (!nonEmpty(spec.id) || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(spec.id)) e.push('id: kebab-case required');
  if (!SPEC_KINDS.includes(spec.kind)) e.push(`kind: one of ${SPEC_KINDS.join(', ')}`);
  for (const k of ['title', 'description']) if (!nonEmpty(spec[k])) e.push(`${k}: required`);
  const t = spec.trigger;
  if (!isObj(t) || !nonEmpty(t.summary) || !nonEmptyArr(t.steps) || !nonEmpty(t.generator)) e.push('trigger: summary, steps[] and generator required (exact reproducible steps; the seed is a parameter of every run)');
  if (!nonEmptyArr(spec.services)) e.push('services: at least one');
  if (!nonEmptyArr(spec.expected_signals)) e.push('expected_signals: concrete telemetry NEXUS must receive (at least one entry)');
  else spec.expected_signals.forEach((s, i) => { if (!['exception', 'log', 'metric', 'deployment'].includes(s?.type) || !nonEmpty(s?.service) || !nonEmpty(s?.description)) e.push(`expected_signals[${i}]: type, service and description required`); });
  if (!isObj(spec.noise_variants) || NOISE_LEVELS.some((l) => !nonEmpty(spec.noise_variants[l]))) e.push('noise_variants: a description for each of L0, L1, L2');
  const rb = spec.expected_rule_behavior;
  if (!isObj(rb) || !Array.isArray(rb.fires) || !Array.isArray(rb.must_not_fire)) e.push('expected_rule_behavior: fires[] and must_not_fire[] required');
  if (!isObj(spec.expected_incident_behavior) || !nonEmpty(spec.expected_incident_behavior.summary)) e.push('expected_incident_behavior.summary: required (created, attached or reopened, correlation key, notifications)');
  e.push(...validateLabels(spec.labels));
  if (!nonEmptyArr(spec.acceptance)) e.push('acceptance: measurable pass criteria required');
  if (!isObj(spec.result_record) || spec.result_record.status !== 'not_run' || !Array.isArray(spec.result_record.runs)) e.push('result_record: { status: "not_run", runs: [] } until a run is recorded (expected vs actual, date, build, measured values)');
  // consistency between the rule expectations in the spec and in the labels
  if (isObj(rb) && Array.isArray(rb.fires) && Array.isArray(spec.labels?.expected_rule_firings)) {
    const a = rb.fires.map((f) => f.rule).sort().join(',');
    const b = spec.labels.expected_rule_firings.map((f) => f.rule).sort().join(',');
    if (a !== b) e.push(`expected_rule_behavior.fires (${a}) must list the same rules as labels.expected_rule_firings (${b})`);
  }
  if (spec.kind === 'negative' && ((spec.labels?.expected_incidents?.length ?? 0) > 0 || (spec.labels?.expected_rule_firings?.length ?? 0) > 0)) e.push('negative scenarios must expect no incident and no rule firing');
  if (spec.kind === 'positive' && !((spec.labels?.expected_incidents?.length ?? 0) > 0)) e.push('positive scenarios must expect at least one incident');
  return e;
}
