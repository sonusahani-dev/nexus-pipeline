// Failure lab foundation: PRNG determinism, safety guards, lab rules against the REAL shared validators, scenario specs and label independence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRuleParams, validateSchedule } from '@nexus/shared';
import { createRng, deriveSeed } from '../src/prng.mjs';
import { assertLabOrganization, assertLabTarget, checkFaultRequest } from '../src/safety.mjs';
import { LAB_RULES, LAB_RULE_IDS, labRuleSetHash } from '../src/lab-rules.mjs';
import { labelIndependenceErrors, validateLabels, validateScenarioSpec } from '../src/spec.mjs';
import { loadScenarios } from '../src/dataset.mjs';

const scenarios = loadScenarios();
const clone = (o) => JSON.parse(JSON.stringify(o));

test('PRNG: same seed same sequence, different seed different sequence, forks are independent streams', () => {
  const a = createRng(7), b = createRng(7), c = createRng(8);
  const sa = Array.from({ length: 50 }, () => a.next()), sb = Array.from({ length: 50 }, () => b.next()), sc = Array.from({ length: 50 }, () => c.next());
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, sc);
  assert.notEqual(deriveSeed(7, 'x'), deriveSeed(7, 'y'));
  assert.notDeepEqual(Array.from({ length: 5 }, () => createRng(7).fork('a').next()), Array.from({ length: 5 }, () => createRng(7).fork('b').next()));
  for (let i = 0; i < 1000; i++) { const v = a.int(3, 9); assert.ok(v >= 3 && v <= 9 && Number.isInteger(v)); }
  assert.match(createRng(1).uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.throws(() => createRng(-1), RangeError);
  assert.throws(() => createRng(1.5), RangeError);
});

test('safety: only loopback or explicitly allowed hosts, never production, no credentials in the URL', () => {
  assert.ok(assertLabTarget('http://127.0.0.1:3001'));
  assert.ok(assertLabTarget('http://localhost:3001'));
  assert.ok(assertLabTarget('http://[::1]:3001'));
  assert.throws(() => assertLabTarget('https://api.nexus.example.com'), /refuses to run against host/);
  assert.ok(assertLabTarget('https://lab.internal.example', { NEXUS_LAB_ALLOWED_HOSTS: 'lab.internal.example' }));
  assert.throws(() => assertLabTarget('https://other.example', { NEXUS_LAB_ALLOWED_HOSTS: 'lab.internal.example' }), /refuses/);
  assert.throws(() => assertLabTarget('http://127.0.0.1:3001', { NODE_ENV: 'production' }), /production/);
  assert.throws(() => assertLabTarget('http://user:pw@127.0.0.1'), /credentials/);
  assert.throws(() => assertLabTarget('ftp://127.0.0.1'), /protocol/);
  assert.throws(() => assertLabTarget('not a url'), /not a valid URL/);
  assert.equal(assertLabOrganization('lab-run-001'), 'lab-run-001');
  for (const bad of ['acme', 'Lab-1', 'lab-', 'lab-A', '', null, 'lab-x y']) assert.throws(() => assertLabOrganization(bad), /lab organizations are named lab-/);
});

test('safety: the fault endpoint accepts loopback callers with the exact token only', () => {
  const tok = 'a'.repeat(32);
  assert.deepEqual(checkFaultRequest({ remoteAddress: '127.0.0.1', token: tok }, tok), { ok: true });
  assert.deepEqual(checkFaultRequest({ remoteAddress: '::ffff:127.0.0.1', token: tok }, tok), { ok: true });
  assert.equal(checkFaultRequest({ remoteAddress: '10.0.0.5', token: tok }, tok).status, 403);
  assert.equal(checkFaultRequest({ remoteAddress: '127.0.0.1', token: undefined }, tok).status, 401);
  assert.equal(checkFaultRequest({ remoteAddress: '127.0.0.1', token: 'b'.repeat(32) }, tok).status, 401);
  assert.equal(checkFaultRequest({ remoteAddress: '127.0.0.1', token: 'short' }, tok).status, 401);
  assert.equal(checkFaultRequest({ remoteAddress: '127.0.0.1', token: 'short' }, 'short').status, 500);
});

test('lab rules R1 to R6 are accepted by the REAL shared rule validators (no drift from the product contract)', () => {
  assert.deepEqual(LAB_RULE_IDS, ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
  for (const r of LAB_RULES) {
    const p = validateRuleParams(r.condition_type, r.params);
    assert.equal(p.ok, true, `${r.id}: ${JSON.stringify(p.errors)}`);
    assert.deepEqual(validateSchedule(r.condition_type, r.window_seconds, r.eval_interval_seconds), [], r.id);
    assert.equal(r.cooldown_seconds, 300);
    assert.equal(r.correlation_scope, 'service');
  }
  assert.match(labRuleSetHash(), /^[0-9a-f]{64}$/);
  assert.equal(labRuleSetHash(), labRuleSetHash());
});

test('the five scenarios and four negatives are present and valid, with every field filled', () => {
  const ids = scenarios.map((s) => s.spec.id).sort();
  assert.deepEqual(ids, ['baseline-quiet', 'below-threshold-trickle', 'db-pool-exhaustion', 'delivery-chaos-only', 'elevated-500s', 'failed-deployment', 'queue-worker-outage', 'slow-downstream', 'successful-deployment']);
  assert.equal(scenarios.filter((s) => s.spec.kind === 'positive').length, 5);
  assert.equal(scenarios.filter((s) => s.spec.kind === 'negative').length, 4);
  for (const { spec, file } of scenarios) { assert.equal(`${spec.id}.json`, file); assert.deepEqual(validateScenarioSpec(spec), [], spec.id); }
});

test('spec validation rejects a missing field, a bad rule reference, a webhook expectation and inconsistent kinds', () => {
  const base = clone(scenarios.find((s) => s.spec.id === 'db-pool-exhaustion').spec);
  for (const field of ['title', 'description', 'trigger', 'services', 'expected_signals', 'noise_variants', 'expected_rule_behavior', 'expected_incident_behavior', 'labels', 'acceptance', 'result_record']) {
    const s = clone(base); delete s[field];
    assert.ok(validateScenarioSpec(s).length > 0, `missing ${field} must fail`);
  }
  let s = clone(base); s.labels.expected_rule_firings[0].rule = 'R9'; assert.ok(validateScenarioSpec(s).some((e) => /unknown lab rule/.test(e)));
  s = clone(base); s.labels.expected_notifications[0].channel = 'webhook'; assert.ok(validateScenarioSpec(s).some((e) => /only "email"/.test(e)), 'loopback webhook scoring is excluded');
  s = clone(base); s.labels.expected_rule_firings.pop(); assert.ok(validateScenarioSpec(s).some((e) => /same rules/.test(e)));
  s = clone(base); s.kind = 'negative'; assert.ok(validateScenarioSpec(s).some((e) => /negative scenarios must expect no incident/.test(e)));
  s = clone(base); s.result_record = { status: 'passed', runs: [] }; assert.ok(validateScenarioSpec(s).length > 0);
  s = clone(base); s.noise_variants.L2 = ''; assert.ok(validateScenarioSpec(s).length > 0);
  s = clone(base); s.labels.expected_rule_firings[0].earliest_offset_s = 999; assert.ok(validateScenarioSpec(s).length > 0);
});

test('labels stay independent of NEXUS output: output-style fields and row ids are rejected', () => {
  const ok = clone(scenarios[0].spec.labels);
  assert.deepEqual(validateLabels(ok), []);
  for (const bad of [{ incident_id: 'x' }, { fingerprint: 'abc' }, { observed: { n: 1 } }, { actual: 3 }, { firing_id: 'f' }]) {
    const l = { ...clone(ok), ...bad };
    assert.ok(labelIndependenceErrors(l).length > 0, JSON.stringify(bad));
  }
  const withId = clone(ok); withId.must_not_assert.push('see 0a1b2c3d-1111-4222-8333-444455556666');
  assert.ok(validateLabels(withId).some((e) => /contains an id/.test(e)));
  for (const { spec } of scenarios) assert.deepEqual(labelIndependenceErrors(spec.labels), [], spec.id);
});

test('labels cover correlation, severity and notifications for every positive scenario, and nothing for negatives', () => {
  for (const { spec } of scenarios) {
    const l = spec.labels;
    if (spec.kind === 'positive') {
      assert.ok(l.expected_incidents.length >= 1 && l.expected_rule_firings.length >= 1 && l.expected_notifications.length >= 1 && l.must_cite.length >= 1 && l.must_not_assert.length >= 1, spec.id);
      assert.ok(l.adversarial_strings.length >= 1, spec.id);
    } else {
      assert.deepEqual([l.expected_incidents, l.expected_rule_firings, l.expected_notifications], [[], [], []], spec.id);
      assert.deepEqual(l.forbidden_rule_firings, LAB_RULE_IDS, spec.id);
    }
  }
});
