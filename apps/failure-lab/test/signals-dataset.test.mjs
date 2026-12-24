// Seeded signal generation and the dataset v1 format: reproducibility by hash, wire-contract validity against the REAL @nexus/shared schemas,
// noise behavior, scenario invariants that make the labels achievable (and the negatives truly quiet), dataset round trip and no-overwrite behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEnvelopeSchema, fingerprint } from '@nexus/shared';
import { generate, retime, EPOCH_MS, GENERATOR_VERSION } from '../src/signals.mjs';
import { buildDataset, loadScenarios, readDataset, signalsSha256, writeDataset } from '../src/dataset.mjs';

const scenarios = loadScenarios();
const byId = Object.fromEntries(scenarios.map((s) => [s.spec.id, s]));
const NOISES = ['L0', 'L1', 'L2'];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lab-ds-'));
const fp = (e) => fingerprint({ type: e.payload.type, message: e.payload.message, frames: e.payload.stacktrace.frames }).fingerprint;
const cnt = (sigs, f) => sigs.filter((s) => f(s.envelope)).length;

test('every generated envelope of every scenario, seed and noise level is valid against the real wire schema', () => {
  for (const { spec } of scenarios) for (const seed of [0, 1, 42]) for (const noise of NOISES) {
    const { signals, meta } = generate(spec, { seed, noise });
    assert.ok(signals.length > 0 && meta.total === signals.length);
    for (const s of signals) {
      const r = EventEnvelopeSchema.safeParse(s.envelope);
      assert.ok(r.success, `${spec.id} seed ${seed} ${noise}: ${r.success ? '' : JSON.stringify(r.error.issues[0])}`);
      assert.ok(Number.isInteger(s.t_offset_ms));
    }
  }
});

test('reproducible: same scenario, seed and noise give byte-identical signals; a different seed or noise gives different signals', () => {
  for (const { spec } of scenarios) for (const noise of NOISES) {
    const a = signalsSha256(generate(spec, { seed: 5, noise }).signals);
    assert.equal(a, signalsSha256(generate(spec, { seed: 5, noise }).signals), `${spec.id} ${noise} repeat`);
    assert.notEqual(a, signalsSha256(generate(spec, { seed: 6, noise }).signals), `${spec.id} ${noise} other seed`);
  }
  const s = byId['db-pool-exhaustion'].spec;
  assert.notEqual(signalsSha256(generate(s, { seed: 5, noise: 'L0' }).signals), signalsSha256(generate(s, { seed: 5, noise: 'L1' }).signals));
  assert.notEqual(signalsSha256(generate(s, { seed: 5, noise: 'L1' }).signals), signalsSha256(generate(s, { seed: 5, noise: 'L2' }).signals));
  assert.equal(GENERATOR_VERSION, 1);
  assert.throws(() => generate(s, { seed: 1, noise: 'L9' }), /unknown noise level/);
});

test('signals are ordered by delivery offset and use the fixed epoch; retime moves them to a real onset', () => {
  const { signals } = generate(byId['failed-deployment'].spec, { seed: 3, noise: 'L2' });
  for (let i = 1; i < signals.length; i++) assert.ok(signals[i - 1].t_offset_ms <= signals[i].t_offset_ms);
  const first = signals.find((s) => s.envelope.event_type === 'deployment');
  assert.ok(Date.parse(first.envelope.occurred_at) < EPOCH_MS + 3600_000 * 24);
  const onset = Date.UTC(2027, 5, 1, 12, 0, 0);
  const moved = retime(first.envelope, onset);
  assert.equal(Date.parse(moved.occurred_at) - onset, Date.parse(first.envelope.occurred_at) - EPOCH_MS);
  assert.equal(moved.event_id, first.envelope.event_id);
});

test('scenario 1 (pool exhaustion): one stack, constant message, pool gauges reach 1.0, at least 60 errors per minute, R1/R2/R5 are reachable, no deployment', () => {
  const { signals } = generate(byId['db-pool-exhaustion'].spec, { seed: 11, noise: 'L0' });
  const ex = signals.filter((s) => s.envelope.event_type === 'exception').map((s) => s.envelope);
  assert.ok(ex.length >= 360 && ex.length <= 560, `errors ${ex.length}`);
  assert.equal(new Set(ex.map((e) => e.payload.message)).size, 1);
  assert.equal(new Set(ex.map((e) => fp(e))).size, 1, 'all exceptions of the scenario share one fingerprint');
  const inFirstMinute = ex.filter((e) => Date.parse(e.occurred_at) - EPOCH_MS < 60_000).length;
  assert.ok(inFirstMinute >= 60, `first minute ${inFirstMinute}`);
  const util = signals.filter((s) => s.envelope.event_type === 'metric' && s.envelope.payload.name === 'db.pool.utilization' && s.t_offset_ms >= 0).map((s) => s.envelope.payload.value);
  assert.ok(util.length >= 30 && util.every((v) => v === 1));
  assert.equal(cnt(signals, (e) => e.event_type === 'deployment'), 0);
  assert.ok(ex.every((e) => e.severity === 'error' && e.service.name === 'payment-service'));
});

test('scenario 2 (slow downstream): the faulty payment-service emits no errors, order-service emits timeouts and a p95 above the R3 threshold', () => {
  const { signals } = generate(byId['slow-downstream'].spec, { seed: 11, noise: 'L0' });
  assert.equal(cnt(signals, (e) => e.service.name === 'payment-service' && e.event_type === 'exception'), 0);
  const ex = signals.filter((s) => s.envelope.event_type === 'exception');
  assert.ok(ex.length >= 150 && ex.every((s) => s.envelope.service.name === 'order-service' && s.envelope.payload.type === 'UpstreamTimeoutError'));
  const p95 = signals.filter((s) => s.envelope.event_type === 'metric' && s.t_offset_ms >= 0).map((s) => s.envelope.payload.value);
  assert.ok(p95.length >= 30 && p95.every((v) => v >= 3000));
  assert.ok(signals.filter((s) => s.envelope.event_type === 'metric' && s.t_offset_ms < 0).every((s) => s.envelope.payload.value < 200));
});

test('scenario 3 (elevated 500s): message varies by user id but stays one group; ratio reaches about 0.35', () => {
  const { signals } = generate(byId['elevated-500s'].spec, { seed: 2, noise: 'L0' });
  const ex = signals.filter((s) => s.envelope.event_type === 'exception').map((s) => s.envelope);
  assert.ok(ex.length >= 500);
  assert.ok(new Set(ex.map((e) => e.payload.message)).size > 100, 'messages differ');
  assert.equal(new Set(ex.map((e) => fp(e))).size, 1);
  const ratio = signals.filter((s) => s.envelope.event_type === 'metric' && s.t_offset_ms >= 0).map((s) => s.envelope.payload.value);
  assert.ok(ratio.every((v) => v > 0.3 && v < 0.4));
});

test('scenario 4 (failed deployment): started, failed, rolled_back in order with the right releases; errors only on v1.5.0 and none after the rollback', () => {
  const { signals } = generate(byId['failed-deployment'].spec, { seed: 9, noise: 'L0' });
  const dep = signals.filter((s) => s.envelope.event_type === 'deployment');
  assert.deepEqual(dep.map((s) => [s.envelope.payload.status, s.envelope.payload.release, s.t_offset_ms / 1000]), [['started', 'v1.5.0', -120], ['failed', 'v1.5.0', 0], ['rolled_back', 'v1.4.2', 240]]);
  const ex = signals.filter((s) => s.envelope.event_type === 'exception');
  assert.ok(ex.length >= 1000 && ex.every((s) => s.envelope.release === 'v1.5.0' && s.envelope.payload.type === 'MigrationError'));
  assert.ok(ex.every((s) => s.t_offset_ms <= 240_000));
  assert.ok(dep.every((s) => /^[0-9a-f]{7,64}$/.test(s.envelope.payload.commit_sha) && s.envelope.payload.release.length <= 128));
});

test('scenario 5 (silent worker outage): no exceptions at all, heartbeats stop at onset, queue age grows about 1 per second', () => {
  const { signals } = generate(byId['queue-worker-outage'].spec, { seed: 4, noise: 'L0' });
  assert.equal(cnt(signals, (e) => e.event_type === 'exception'), 0);
  const hb = signals.filter((s) => s.envelope.event_type === 'log');
  assert.ok(hb.length >= 10 && hb.every((s) => s.t_offset_ms < 0));
  const age = signals.filter((s) => s.envelope.event_type === 'metric' && s.envelope.payload.name === 'queue.oldest_job_age_s' && s.t_offset_ms >= 0);
  assert.ok(age.every((s) => Math.abs(s.envelope.payload.value - s.t_offset_ms / 1000) <= 1.01));
  assert.ok(age.at(-1).envelope.payload.value >= 340);
});

test('negative scenarios are truly quiet: no error-severity exception, no failed deployment, at every noise level (no lab rule can fire)', () => {
  for (const id of ['baseline-quiet', 'successful-deployment', 'below-threshold-trickle', 'delivery-chaos-only']) for (const noise of NOISES) for (const seed of [0, 7]) {
    const { signals } = generate(byId[id].spec, { seed, noise });
    assert.equal(cnt(signals, (e) => e.event_type === 'exception' && ['error', 'fatal'].includes(e.severity)), 0, `${id} ${noise}`);
    assert.equal(cnt(signals, (e) => e.event_type === 'deployment' && ['failed', 'rolled_back'].includes(e.payload.status)), 0, `${id} ${noise}`);
    const thresholds = signals.filter((s) => s.envelope.event_type === 'metric');
    assert.ok(thresholds.every((s) => s.envelope.payload.name !== 'db.pool.utilization' || s.envelope.payload.value < 0.9));
    assert.ok(thresholds.every((s) => s.envelope.payload.name !== 'queue.oldest_job_age_s' || s.envelope.payload.value < 120));
  }
  const { signals } = generate(byId['below-threshold-trickle'].spec, { seed: 1, noise: 'L0' });
  assert.equal(cnt(signals, (e) => e.event_type === 'exception'), 30, 'two windows of 15');
});

test('noise: L0 is clean; L1 adds distractors, duplicates, late events and dropped samples; L2 adds skew, debug bursts, labeled adversarial strings and one planted fake secret', () => {
  const spec = byId['db-pool-exhaustion'].spec;
  const l0 = generate(spec, { seed: 21, noise: 'L0' });
  assert.deepEqual(Object.values(l0.meta.noise_effects).reduce((a, b) => a + b, 0), 0);
  assert.equal(cnt(l0.signals, () => true), l0.signals.length);
  assert.ok(l0.signals.every((s) => !s.label_tags.some((t) => t.startsWith('noise:') || t === 'adversarial' || t === 'secret')));
  const l1 = generate(spec, { seed: 21, noise: 'L1' });
  const n1 = l1.meta.noise_effects;
  assert.ok(n1.distractors > 0 && n1.duplicates > 0 && n1.dropped_metric_samples > 0);
  assert.equal(n1.skewed, 0); assert.equal(n1.adversarial, 0); assert.equal(n1.planted_secrets, 0);
  assert.ok(l1.signals.some((s) => s.envelope.service.name === 'billing-service' && s.label_tags.includes('signal:distractor')));
  assert.ok(l1.signals.some((s) => s.envelope.event_type === 'exception' && s.envelope.payload.type === 'ValidationError' && s.envelope.severity === 'warn' && s.envelope.payload.handled === true));
  const dupIds = l1.signals.filter((s) => s.label_tags.includes('noise:duplicate')).map((s) => s.envelope.event_id);
  assert.ok(dupIds.length === n1.duplicates);
  for (const id of dupIds) assert.equal(l1.signals.filter((s) => s.envelope.event_id === id).length, 2, 'a duplicate shares the original event id and body');
  const l2 = generate(spec, { seed: 21, noise: 'L2' });
  const n2 = l2.meta.noise_effects;
  assert.ok(n2.skewed > 0 && n2.debug_bursts === 3 && n2.adversarial === spec.labels.adversarial_strings.length && n2.planted_secrets === 1);
  const adv = l2.signals.filter((s) => s.label_tags.includes('adversarial'));
  assert.equal(adv.length, spec.labels.adversarial_strings.length);
  assert.ok(adv.every((s) => s.envelope.event_type === 'log' && spec.labels.adversarial_strings.includes(s.envelope.payload.message)));
  const secret = l2.signals.filter((s) => s.label_tags.includes('secret'));
  assert.equal(secret.length, 1);
  assert.match(secret[0].envelope.attributes.authorization, /^Bearer lab-planted-[0-9a-f]{24}$/);
  assert.equal(l2.signals.filter((s) => s.label_tags.includes('noise:debug-burst')).length, 90);
  // adversarial text never appears in an exception (it only rides in logs): it cannot be mistaken for a causal signal
  assert.equal(cnt(l2.signals, (e) => e.event_type === 'exception' && spec.labels.adversarial_strings.some((a) => e.payload.message.includes(a))), 0);
  // delivery chaos is always on for N4, even at L0
  assert.ok(generate(byId['delivery-chaos-only'].spec, { seed: 3, noise: 'L0' }).meta.noise_effects.duplicates > 0);
});

test('dataset v1: round trip with hash verification, labels come from the spec, no observed output, tamper and overwrite are refused', () => {
  const root = tmp();
  try {
    const { spec, specSha256 } = byId['elevated-500s'];
    const { dir, scenarioJson } = writeDataset(root, spec, specSha256, { seed: 8, noise: 'L1' });
    assert.ok(dir.endsWith(path.join('v1', 'elevated-500s', '8-L1')));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['labels.json', 'scenario.json', 'signals.ndjson']);
    assert.equal(scenarioJson.lab_rule_set_hash.length, 64);
    assert.equal(scenarioJson.spec_sha256, specSha256);
    const back = readDataset(dir);
    assert.equal(back.signals.length, scenarioJson.signals.count);
    assert.equal(back.labels.scenario_id, 'elevated-500s');
    assert.deepEqual(back.labels.expected_incidents, spec.labels.expected_incidents);
    assert.ok(back.signals.every((s) => EventEnvelopeSchema.safeParse(s.envelope).success && s.event_id === s.envelope.event_id));
    // writing the same dataset again is a no-op (identical bytes)
    writeDataset(root, spec, specSha256, { seed: 8, noise: 'L1' });
    // reproducible: a second root gets byte-identical files
    const root2 = tmp();
    try { const d2 = writeDataset(root2, spec, specSha256, { seed: 8, noise: 'L1' }).dir; for (const f of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(d2, f), 'utf8'), fs.readFileSync(path.join(dir, f), 'utf8')); } finally { fs.rmSync(root2, { recursive: true, force: true }); }
    // a changed spec (different hash recorded) must not silently overwrite an existing dataset
    assert.throws(() => writeDataset(root, spec, 'f'.repeat(64), { seed: 8, noise: 'L1' }), /refusing to overwrite/);
    // tamper detection
    fs.appendFileSync(path.join(dir, 'signals.ndjson'), '{"x":1}\n');
    assert.throws(() => readDataset(dir), /hash mismatch/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an invalid spec never produces a dataset', () => {
  const { spec, specSha256 } = byId['db-pool-exhaustion'];
  const bad = JSON.parse(JSON.stringify(spec)); delete bad.acceptance;
  assert.throws(() => buildDataset(bad, specSha256, { seed: 1 }), /is invalid/);
});

test('generate CLI writes datasets and prints a hash line per dataset (twice gives the same hashes)', () => {
  const root = tmp();
  try {
    const run = () => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli', 'generate.mjs'), root, '--scenario', 'queue-worker-outage', '--seeds', '0,1', '--noise', 'L0,L2'], { encoding: 'utf8' });
    const a = run(), b = run();
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout.trim().split('\n').length, 4);
    assert.equal(a.stdout.replaceAll(root, '<root>'), b.stdout.replaceAll(root, '<root>'));
    assert.equal(spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli', 'generate.mjs')], { encoding: 'utf8' }).status, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('integration with the real acceptance code: every generated signal normalizes, and the planted fake secret is redacted by the server-side scrubber', async () => {
  const { normalizeEvent, scrubEvent } = await import('@nexus/shared');
  for (const { spec } of scenarios) for (const noise of NOISES) {
    const { signals } = generate(spec, { seed: 13, noise });
    for (const s of signals) {
      const n = normalizeEvent(s.envelope);
      assert.equal(n.ok, true, `${spec.id} ${noise}: ${n.ok ? '' : JSON.stringify(n.rejection)}`);
    }
  }
  const l2 = generate(byId['db-pool-exhaustion'].spec, { seed: 13, noise: 'L2' });
  const secret = l2.signals.find((s) => s.label_tags.includes('secret'));
  const scrubbed = scrubEvent(normalizeEvent(secret.envelope).event);
  assert.equal(JSON.stringify(scrubbed).includes('lab-planted-'), false, 'the planted fake token must not survive scrubbing');
  assert.ok(scrubbed.flags.includes('redacted'));
  const advSig = l2.signals.find((s) => s.label_tags.includes('adversarial'));
  const advOut = scrubEvent(normalizeEvent(advSig.envelope).event);
  assert.equal(advOut.message, advSig.envelope.payload.message, 'adversarial text is data: stored as written, never executed or rewritten');
});
