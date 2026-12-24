// Unit tests for replay timeline and timestamp calculations (Milestone 2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCENARIO_3_CONSTANTS,
  calculateOnsetT0,
  offsetToOccurredAt,
  computeReplaySchedule,
  buildBatchedSchedule,
  calculateSettleWindow,
  verifyScenario3Signals,
} from '../src/runner/timeline.mjs';
import { loadScenarios } from '../src/dataset.mjs';
import { generate } from '../src/signals.mjs';

function getScenario3Signals() {
  const scenarios = loadScenarios();
  const s3 = scenarios.find((s) => s.spec.id === 'elevated-500s');
  if (!s3) throw new Error('elevated-500s scenario not found');
  const { signals } = generate(s3.spec, { seed: 42, noise: 'L0' });
  return signals;
}

test('runner-timeline: SCENARIO_3_CONSTANTS holds exact mathematical boundaries', () => {
  assert.equal(SCENARIO_3_CONSTANTS.scenarioId, 'elevated-500s');
  assert.equal(SCENARIO_3_CONSTANTS.counts.exception, 540);
  assert.equal(SCENARIO_3_CONSTANTS.counts.metric, 30);
  assert.equal(SCENARIO_3_CONSTANTS.counts.metricBaseline, 12);
  assert.equal(SCENARIO_3_CONSTANTS.counts.metricFault, 18);
  assert.equal(SCENARIO_3_CONSTANTS.counts.log, 0);
  assert.equal(SCENARIO_3_CONSTANTS.counts.deployment, 0);
  assert.equal(SCENARIO_3_CONSTANTS.counts.total, 570);

  assert.equal(SCENARIO_3_CONSTANTS.offsets.earliestMs, -120_000);
  assert.equal(SCENARIO_3_CONSTANTS.offsets.logicalOnsetMs, 0);
  assert.equal(SCENARIO_3_CONSTANTS.offsets.finalSignalMs, 179_700);
  assert.equal(SCENARIO_3_CONSTANTS.offsets.baselineStepMs, 10_000);
  assert.equal(SCENARIO_3_CONSTANTS.offsets.faultMetricStepMs, 10_000);
  assert.equal(SCENARIO_3_CONSTANTS.offsets.pacingDurationMs, 300_000);
});

test('runner-timeline: calculateOnsetT0 maps Tstart to logical onset T0 (+120s)', () => {
  const Tstart = 1_700_000_000_000;
  const T0 = calculateOnsetT0(Tstart);
  assert.equal(T0, Tstart + 120_000);

  assert.throws(() => calculateOnsetT0('invalid'), /Invalid startTimeMs/);
  assert.throws(() => calculateOnsetT0(NaN), /Invalid startTimeMs/);
});

test('runner-timeline: offsetToOccurredAt produces valid ISO timestamps', () => {
  const T0 = 1_700_000_120_000;
  const isoBaseline = offsetToOccurredAt(-120_000, T0);
  assert.equal(new Date(isoBaseline).getTime(), 1_700_000_000_000);

  const isoOnset = offsetToOccurredAt(0, T0);
  assert.equal(new Date(isoOnset).getTime(), 1_700_000_120_000);

  const isoFault = offsetToOccurredAt(179_700, T0);
  assert.equal(new Date(isoFault).getTime(), 1_700_000_120_000 + 179_700);

  assert.throws(() => offsetToOccurredAt('bad', T0), /Invalid tOffsetMs/);
});

test('runner-timeline: verifyScenario3Signals succeeds on real generated Scenario 3 signals', () => {
  const signals = getScenario3Signals();
  assert.equal(signals.length, 570);
  assert.equal(verifyScenario3Signals(signals), true);
});

test('runner-timeline: verifyScenario3Signals detects discrepancies', () => {
  assert.throws(() => verifyScenario3Signals(null), /must be an array/);

  // Missing exception
  const signalsShort = getScenario3Signals().slice(1);
  assert.throws(() => verifyScenario3Signals(signalsShort), /Scenario 3 count mismatch/);

  // Altered offset
  const badSignals = getScenario3Signals();
  const tampered = [
    { ...badSignals[0], t_offset_ms: -110_000 },
    ...badSignals.slice(1),
  ];
  assert.throws(() => verifyScenario3Signals(tampered), /Baseline offset mismatch at index 0/);
});

test('runner-timeline: computeReplaySchedule calculates monotonic delivery offsets', () => {
  const signals = getScenario3Signals();
  const Tstart = 1_700_000_000_000;
  const schedule = computeReplaySchedule(signals, { startTimeMs: Tstart });

  assert.equal(schedule.length, 570);
  // First signal scheduled at offset 0
  assert.equal(schedule[0].scheduledOffsetMs, 0);
  assert.equal(schedule[0].scheduledAtMs, Tstart);
  assert.equal(schedule[0].t_offset_ms, -120_000);

  // Final signal scheduled at offset 299,700 ms (179,700 - (-120,000))
  const last = schedule[schedule.length - 1];
  assert.equal(last.scheduledOffsetMs, 299_700);
  assert.equal(last.scheduledAtMs, Tstart + 299_700);
  assert.equal(last.t_offset_ms, 179_700);

  // Verify timestamps are monotonic
  for (let i = 1; i < schedule.length; i++) {
    assert.ok(schedule[i].scheduledOffsetMs >= schedule[i - 1].scheduledOffsetMs);
    assert.ok(schedule[i].scheduledAtMs >= schedule[i - 1].scheduledAtMs);
  }
});

test('runner-timeline: buildBatchedSchedule creates deterministic 1-second batches with idempotency keys', () => {
  const signals = getScenario3Signals();
  const Tstart = 1_700_000_000_000;
  const schedule = computeReplaySchedule(signals, { startTimeMs: Tstart });
  const batches = buildBatchedSchedule(schedule, { runId: 'test-run-123', batchIntervalMs: 1_000 });

  assert.ok(batches.length > 0);
  // Verify batch structure and idempotency keys
  for (const b of batches) {
    assert.match(b.idempotencyKey, /^lab-s3-test-run-123-b\d+$/);
    assert.ok(b.signals.length > 0);
    assert.equal(typeof b.scheduledOffsetMs, 'number');
  }

  // First batch at 0s
  assert.equal(batches[0].batchIndex, 0);
  assert.equal(batches[0].idempotencyKey, 'lab-s3-test-run-123-b0');

  // Verify total signals across batches matches exactly 570
  const totalCount = batches.reduce((acc, b) => acc + b.signals.length, 0);
  assert.equal(totalCount, 570);

  assert.throws(() => buildBatchedSchedule(schedule, { runId: '' }), /runId is required/);
});

test('runner-timeline: calculateSettleWindow correctly computes deadline from completion', () => {
  const Tcompleted = 1_700_000_300_000;
  const windowDefault = calculateSettleWindow(Tcompleted);
  assert.equal(windowDefault.settleStartMs, Tcompleted);
  assert.equal(windowDefault.settleDeadlineMs, Tcompleted + 90_000);
  assert.equal(windowDefault.durationMs, 90_000);

  const windowCustom = calculateSettleWindow(Tcompleted, 60_000);
  assert.equal(windowCustom.settleDeadlineMs, Tcompleted + 60_000);
  assert.equal(windowCustom.durationMs, 60_000);

  assert.throws(() => calculateSettleWindow('bad'), /Invalid replayCompletedAtMs/);
  assert.throws(() => calculateSettleWindow(Tcompleted, -10), /Invalid settleTimeoutMs/);
});
